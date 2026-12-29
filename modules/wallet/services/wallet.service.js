import mongoose from "mongoose";
import { walletRepository } from "../repositories/wallet.repository.js";
import { walletLedgerRepository } from "../repositories/walletLedger.repository.js";
import { AppError, BadRequestError, ConflictError } from "../../../errors/index.js";
import {
  assertNonEmptyString,
  assertValidObjectId,
  assertValidPurpose,
  DEFAULT_WALLET_CURRENCY,
  minorToMajor,
  normalizeCurrency,
  parseMonetaryAmount,
  validatePagination,
} from "../domain/money.js";

const MAX_TRANSACTION_RETRIES = 5;
const MAX_COMMIT_RETRIES = 3;

let verifiedReplicaSetClient = null;
let verifiedReplicaSetStatus = null;

function isTransientTransactionError(error) {
  if (!error) return false;
  if (typeof error.hasErrorLabel === "function" && error.hasErrorLabel("TransientTransactionError")) {
    return true;
  }
  if (Array.isArray(error.errorLabels) && error.errorLabels.includes("TransientTransactionError")) {
    return true;
  }
  if (error.isTransientWalletCreationConflict) {
    return true;
  }
  // MongoDB WriteConflict (112) or LockTimeout (24 / 211)
  return error.code === 112;
}

function isUnknownCommitResultError(error) {
  if (!error) return false;
  if (typeof error.hasErrorLabel === "function" && error.hasErrorLabel("UnknownTransactionCommitResult")) {
    return true;
  }
  return Array.isArray(error.errorLabels) && error.errorLabels.includes("UnknownTransactionCommitResult");
}

function isIdempotencyDuplicateError(error) {
  if (!error || error.code !== 11000) return false;
  if (error.keyPattern && "idempotencyKey" in error.keyPattern) return true;
  if (error.keyValue && "idempotencyKey" in error.keyValue) return true;
  return typeof error.message === "string" && error.message.includes("idempotencyKey");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Verifies MongoDB replica-set / mongos support explicitly using admin command `hello`.
 * Rejects standalone MongoDB deployments so financial operations never run un-transacted.
 */
async function assertReplicaSetReady() {
  if (mongoose.connection?.readyState === 1 && mongoose.connection?.db) {
    const clientRef = mongoose.connection.getClient?.() || mongoose.connection.db;
    if (verifiedReplicaSetClient === clientRef && verifiedReplicaSetStatus === true) {
      return;
    }

    let helloResult;
    try {
      helloResult = await mongoose.connection.db.admin().command({ hello: 1 });
    } catch (err) {
      throw new AppError("Unable to verify MongoDB transaction capability", 503);
    }

    const supportsTransactions = Boolean(
      helloResult?.setName || helloResult?.msg === "isdbgrid"
    );

    if (!supportsTransactions) {
      verifiedReplicaSetClient = null;
      verifiedReplicaSetStatus = false;
      throw new AppError(
        "MongoDB replica set is required for atomic wallet transactions",
        503
      );
    }

    verifiedReplicaSetClient = clientRef;
    verifiedReplicaSetStatus = true;
    return;
  }

  verifiedReplicaSetClient = null;
  verifiedReplicaSetStatus = null;

  // Allow mocked mongoose.startSession in isolated unit tests only
  const isMockedUnitTest =
    process.env.NODE_ENV === "test" &&
    typeof mongoose.startSession?.mock === "object";

  if (!isMockedUnitTest) {
    throw new AppError("Database connection is not ready for wallet transactions", 503);
  }
}

/**
 * Executes an operation inside a MongoDB ACID snapshot transaction with retry support for
 * TransientTransactionError and UnknownTransactionCommitResult.
 */
async function runInTransaction(operation) {
  await assertReplicaSetReady();

  for (let attempt = 0; attempt <= MAX_TRANSACTION_RETRIES; attempt++) {
    const session = await mongoose.startSession();
    try {
      session.startTransaction({
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
        readPreference: "primary",
      });

      const result = await operation(session);

      let commitAttempt = 0;
      while (true) {
        try {
          await session.commitTransaction();
          break;
        } catch (commitError) {
          if (isUnknownCommitResultError(commitError) && commitAttempt < MAX_COMMIT_RETRIES) {
            commitAttempt++;
            continue;
          }
          throw commitError;
        }
      }

      return result;
    } catch (error) {
      try {
        if (typeof session.inTransaction === "function" && session.inTransaction()) {
          await session.abortTransaction();
        }
      } catch {
        // Ignore secondary abort failure during cleanup
      }

      if (isTransientTransactionError(error) && attempt < MAX_TRANSACTION_RETRIES) {
        const backoffMs = 15 * (attempt + 1) + Math.floor(Math.random() * 25);
        await sleep(backoffMs);
        continue;
      }

      throw error;
    } finally {
      await session.endSession();
    }
  }
}

/**
 * Validates that an existing idempotency ledger entry strictly matches the incoming request.
 * Prevents cross-user access and parameter-mismatch key reuse.
 */
function assertIdempotencyMatches(existingLedger, incoming) {
  if (!existingLedger) {
    throw new AppError("Idempotency lookup inconsistency", 500);
  }

  if (!existingLedger.userId || String(existingLedger.userId) !== String(incoming.userId)) {
    throw new ConflictError("Idempotency key conflict: belongs to another user or transaction");
  }

  if (existingLedger.type !== incoming.type) {
    throw new ConflictError(
      `Idempotency key '${incoming.idempotencyKey}' already used for type '${existingLedger.type}'`
    );
  }

  const existingCurrency = existingLedger.currency
    ? normalizeCurrency(existingLedger.currency)
    : incoming.currency;

  if (existingCurrency !== incoming.currency) {
    throw new ConflictError(
      `Idempotency key '${incoming.idempotencyKey}' already used with currency '${existingCurrency}'`
    );
  }

  const existingAmountMinor =
    existingLedger.amountMinor !== undefined && existingLedger.amountMinor !== null
      ? existingLedger.amountMinor
      : parseMonetaryAmount(existingLedger.amount, existingCurrency).minorUnits;

  if (existingAmountMinor !== incoming.minorUnits) {
    throw new ConflictError(
      `Idempotency key '${incoming.idempotencyKey}' already used with a different amount`
    );
  }

  if (existingLedger.purpose !== undefined && existingLedger.purpose !== incoming.purpose) {
    throw new ConflictError(
      `Idempotency key '${incoming.idempotencyKey}' already used with a different purpose`
    );
  }

  if (
    existingLedger.referenceId !== undefined &&
    String(existingLedger.referenceId) !== String(incoming.referenceId)
  ) {
    throw new ConflictError(
      `Idempotency key '${incoming.idempotencyKey}' already used with a different referenceId`
    );
  }
}

/**
 * Sanitizes low-level MongoDB errors so internal database implementation details are never leaked.
 */
function translateDatabaseError(error) {
  if (error instanceof AppError) {
    throw error;
  }

  if (error?.name === "ValidationError") {
    const messages = Object.values(error.errors || {}).map((e) => e.message).join(", ");
    throw new BadRequestError(messages || "Invalid wallet transaction data");
  }

  if (error?.name === "CastError") {
    throw new BadRequestError("Invalid identifier provided");
  }

  if (isTransientTransactionError(error)) {
    throw new AppError("Wallet service temporarily busy due to concurrent updates. Please retry.", 503);
  }

  throw new AppError("Wallet transaction failed due to a database error", 500);
}

export const walletService = {
  /**
   * Retrieves the wallet for a user, creating one atomically if it does not exist yet.
   */
  async getWallet(userId, currency = DEFAULT_WALLET_CURRENCY) {
    assertValidObjectId(userId, "User ID");
    const normalizedCurrency = normalizeCurrency(currency);
    if (normalizedCurrency !== DEFAULT_WALLET_CURRENCY) {
      return await walletRepository.getOrCreateWallet(userId, normalizedCurrency);
    }
    return await walletRepository.getOrCreateWallet(userId);
  },

  /**
   * Credits a user's wallet atomically inside a MongoDB replica-set transaction with
   * strict idempotency parameter checks, integer minor-unit arithmetic, and immutable ledger logging.
   */
  async creditWallet({
    userId,
    amount,
    currency = DEFAULT_WALLET_CURRENCY,
    purpose,
    referenceId,
    idempotencyKey,
    description = "",
    metadata = {},
  }) {
    assertValidObjectId(userId, "User ID");
    const normalizedCurrency = normalizeCurrency(currency);
    const parsed = parseMonetaryAmount(amount, normalizedCurrency);
    const validPurpose = assertValidPurpose(purpose);
    const validReferenceId = assertNonEmptyString(referenceId, "Reference ID");
    const validIdempotencyKey = assertNonEmptyString(idempotencyKey, "Idempotency key");

    const incomingSummary = {
      userId: String(userId),
      type: "credit",
      minorUnits: parsed.minorUnits,
      currency: normalizedCurrency,
      purpose: validPurpose,
      referenceId: validReferenceId,
      idempotencyKey: validIdempotencyKey,
    };

    try {
      return await runInTransaction(async (session) => {
        // 1. Idempotency check inside transaction snapshot
        const existingLedger = await walletLedgerRepository.findByIdempotencyKey(
          validIdempotencyKey,
          session
        );

        if (existingLedger) {
          assertIdempotencyMatches(existingLedger, incomingSummary);
          const wallet = await walletRepository.findByUserId(userId, session);
          return {
            success: true,
            alreadyProcessed: true,
            wallet,
            ledger: existingLedger,
          };
        }

        // 2. Find or create wallet atomically
        const wallet = await walletRepository.getOrCreateWallet(
          userId,
          normalizedCurrency,
          session
        );

        if (wallet.status !== "active") {
          throw new BadRequestError(`Wallet is currently ${wallet.status}`);
        }

        const walletCurrency = normalizeCurrency(wallet.currency || normalizedCurrency);
        if (walletCurrency !== normalizedCurrency) {
          throw new BadRequestError(
            `Currency mismatch: wallet is ${walletCurrency}, cannot credit in ${normalizedCurrency}`
          );
        }

        // 3. Atomically credit wallet
        const updatedWallet = await walletRepository.atomicCredit(
          wallet._id,
          parsed.majorAmount,
          session
        );

        if (!updatedWallet) {
          throw new AppError("Failed to credit wallet balance", 500);
        }

        const balanceAfterMinor =
          updatedWallet.balanceMinor !== undefined && updatedWallet.balanceMinor !== null
            ? updatedWallet.balanceMinor
            : parseMonetaryAmount(updatedWallet.balance, walletCurrency, { allowZero: true }).minorUnits;

        const balanceBeforeMinor = balanceAfterMinor - parsed.minorUnits;
        if (balanceBeforeMinor < 0) {
          throw new AppError("Wallet balance accounting invariant violated during credit", 500);
        }

        const balanceBefore = minorToMajor(balanceBeforeMinor, walletCurrency);
        const balanceAfter = minorToMajor(balanceAfterMinor, walletCurrency);

        // 4. Create immutable ledger entry inside the exact same transaction
        const ledger = await walletLedgerRepository.createEntry(
          {
            walletId: wallet._id,
            userId,
            type: "credit",
            amount: parsed.majorAmount,
            amountMinor: parsed.minorUnits,
            currency: walletCurrency,
            balanceBefore,
            balanceBeforeMinor,
            balanceAfter,
            balanceAfterMinor,
            purpose: validPurpose,
            referenceId: validReferenceId,
            idempotencyKey: validIdempotencyKey,
            description: typeof description === "string" ? description.trim() : "",
            metadata: metadata && typeof metadata === "object" ? metadata : {},
          },
          session
        );

        return {
          success: true,
          alreadyProcessed: false,
          wallet: updatedWallet,
          ledger,
        };
      });
    } catch (error) {
      if (isIdempotencyDuplicateError(error)) {
        const committedLedger = await walletLedgerRepository.findByIdempotencyKey(validIdempotencyKey);
        assertIdempotencyMatches(committedLedger, incomingSummary);
        const wallet = await walletRepository.findByUserId(userId);
        return {
          success: true,
          alreadyProcessed: true,
          wallet,
          ledger: committedLedger,
        };
      }
      translateDatabaseError(error);
    }
  },

  /**
   * Debits a user's wallet atomically inside a MongoDB replica-set transaction with
   * strict overdraft protection, zero partial debit, currency match, and immutable ledger logging.
   */
  async debitWallet({
    userId,
    amount,
    currency = DEFAULT_WALLET_CURRENCY,
    purpose,
    referenceId,
    idempotencyKey,
    description = "",
    metadata = {},
  }) {
    assertValidObjectId(userId, "User ID");
    const normalizedCurrency = normalizeCurrency(currency);
    const parsed = parseMonetaryAmount(amount, normalizedCurrency);
    const validPurpose = assertValidPurpose(purpose);
    const validReferenceId = assertNonEmptyString(referenceId, "Reference ID");
    const validIdempotencyKey = assertNonEmptyString(idempotencyKey, "Idempotency key");

    const incomingSummary = {
      userId: String(userId),
      type: "debit",
      minorUnits: parsed.minorUnits,
      currency: normalizedCurrency,
      purpose: validPurpose,
      referenceId: validReferenceId,
      idempotencyKey: validIdempotencyKey,
    };

    try {
      return await runInTransaction(async (session) => {
        // 1. Idempotency check inside transaction snapshot
        const existingLedger = await walletLedgerRepository.findByIdempotencyKey(
          validIdempotencyKey,
          session
        );

        if (existingLedger) {
          assertIdempotencyMatches(existingLedger, incomingSummary);
          const wallet = await walletRepository.findByUserId(userId, session);
          return {
            success: true,
            alreadyProcessed: true,
            wallet,
            ledger: existingLedger,
          };
        }

        // 2. Fetch wallet inside transaction
        const wallet = await walletRepository.findByUserId(userId, session);

        if (!wallet) {
          return {
            success: false,
            reason: "WALLET_NOT_FOUND",
            message: "Wallet does not exist",
            available: 0,
            required: parsed.majorAmount,
          };
        }

        if (wallet.status !== "active") {
          return {
            success: false,
            reason: "WALLET_INACTIVE",
            message: `Wallet is currently ${wallet.status}`,
            available: wallet.balance,
            required: parsed.majorAmount,
          };
        }

        const walletCurrency = normalizeCurrency(wallet.currency || normalizedCurrency);
        if (walletCurrency !== normalizedCurrency) {
          throw new BadRequestError(
            `Currency mismatch: wallet is ${walletCurrency}, cannot debit in ${normalizedCurrency}`
          );
        }

        // 3. Exact integer minor-unit balance check (Strict: zero partial debit)
        const currentMinor =
          wallet.balanceMinor !== undefined && wallet.balanceMinor !== null
            ? wallet.balanceMinor
            : parseMonetaryAmount(wallet.balance, walletCurrency, { allowZero: true }).minorUnits;

        if (currentMinor < parsed.minorUnits) {
          return {
            success: false,
            reason: "INSUFFICIENT_FUNDS",
            message: "Insufficient wallet balance",
            available: minorToMajor(currentMinor, walletCurrency),
            required: parsed.majorAmount,
          };
        }

        // 4. Atomic conditional debit ($gte balance check in MongoDB)
        const updatedWallet = await walletRepository.atomicDebit(
          wallet._id,
          parsed.majorAmount,
          session
        );

        if (!updatedWallet) {
          const latestWallet = await walletRepository.findByUserId(userId, session);
          if (!latestWallet) {
            return {
              success: false,
              reason: "WALLET_NOT_FOUND",
              message: "Wallet does not exist",
              available: 0,
              required: parsed.majorAmount,
            };
          }
          if (latestWallet.status !== "active") {
            return {
              success: false,
              reason: "WALLET_INACTIVE",
              message: `Wallet is currently ${latestWallet.status}`,
              available: latestWallet.balance,
              required: parsed.majorAmount,
            };
          }
          return {
            success: false,
            reason: "INSUFFICIENT_FUNDS",
            message: "Insufficient wallet balance due to concurrent transaction",
            available: latestWallet.balance,
            required: parsed.majorAmount,
          };
        }

        const balanceAfterMinor =
          updatedWallet.balanceMinor !== undefined && updatedWallet.balanceMinor !== null
            ? updatedWallet.balanceMinor
            : parseMonetaryAmount(updatedWallet.balance, walletCurrency, { allowZero: true }).minorUnits;

        const balanceBeforeMinor = balanceAfterMinor + parsed.minorUnits;
        const balanceBefore = minorToMajor(balanceBeforeMinor, walletCurrency);
        const balanceAfter = minorToMajor(balanceAfterMinor, walletCurrency);

        // 5. Create immutable ledger entry inside the exact same transaction
        const ledger = await walletLedgerRepository.createEntry(
          {
            walletId: wallet._id,
            userId,
            type: "debit",
            amount: parsed.majorAmount,
            amountMinor: parsed.minorUnits,
            currency: walletCurrency,
            balanceBefore,
            balanceBeforeMinor,
            balanceAfter,
            balanceAfterMinor,
            purpose: validPurpose,
            referenceId: validReferenceId,
            idempotencyKey: validIdempotencyKey,
            description: typeof description === "string" ? description.trim() : "",
            metadata: metadata && typeof metadata === "object" ? metadata : {},
          },
          session
        );

        return {
          success: true,
          alreadyProcessed: false,
          wallet: updatedWallet,
          ledger,
        };
      });
    } catch (error) {
      if (isIdempotencyDuplicateError(error)) {
        const committedLedger = await walletLedgerRepository.findByIdempotencyKey(validIdempotencyKey);
        assertIdempotencyMatches(committedLedger, incomingSummary);
        const wallet = await walletRepository.findByUserId(userId);
        return {
          success: true,
          alreadyProcessed: true,
          wallet,
          ledger: committedLedger,
        };
      }
      translateDatabaseError(error);
    }
  },

  /**
   * Retrieves paginated ledger history for user with strict pagination validation.
   */
  async getTransactionHistory(userId, { page = 1, limit = 20 } = {}) {
    assertValidObjectId(userId, "User ID");
    const safePagination = validatePagination({ page, limit });
    return await walletLedgerRepository.findLedgerByUserId(userId, safePagination);
  },
};
