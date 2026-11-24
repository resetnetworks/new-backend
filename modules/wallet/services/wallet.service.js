import mongoose from "mongoose";
import { walletRepository } from "../repositories/wallet.repository.js";
import { walletLedgerRepository } from "../repositories/walletLedger.repository.js";
import { BadRequestError, NotFoundError } from "../../../errors/index.js";

/**
 * Normalizes numbers to exact 2-decimal precision to prevent floating-point anomalies
 */
const roundToTwo = (num) => Math.round((Number(num) + Number.EPSILON) * 100) / 100;

export const walletService = {
  /**
   * Retrieves the wallet for a user, creating one if it does not exist yet.
   */
  async getWallet(userId) {
    if (!userId) throw new BadRequestError("User ID is required");
    return await walletRepository.getOrCreateWallet(userId);
  },

  /**
   * Credits a user's wallet atomically with full ledger tracking.
   * Fully idempotent by idempotencyKey.
   */
  async creditWallet({
    userId,
    amount,
    currency = "INR",
    purpose,
    referenceId,
    idempotencyKey,
    description = "",
    metadata = {},
  }) {
    if (!userId) throw new BadRequestError("User ID is required");
    const numericAmount = roundToTwo(amount);
    if (!numericAmount || numericAmount <= 0) {
      throw new BadRequestError("Credit amount must be greater than zero");
    }
    if (!idempotencyKey) {
      throw new BadRequestError("Idempotency key is required for wallet credit");
    }
    if (!referenceId) {
      throw new BadRequestError("Reference ID is required for wallet credit");
    }

    const session = await mongoose.startSession();

    try {
      let isReplicaSet = true;
      try {
        session.startTransaction();
      } catch (e) {
        isReplicaSet = false;
      }

      const activeSession = isReplicaSet ? session : null;

      // 1. Idempotency check
      const existingLedger = await walletLedgerRepository.findByIdempotencyKey(
        idempotencyKey,
        activeSession
      );

      if (existingLedger) {
        if (activeSession) await session.abortTransaction();
        const wallet = await walletRepository.findByUserId(userId);
        return {
          success: true,
          alreadyProcessed: true,
          wallet,
          ledger: existingLedger,
        };
      }

      // 2. Find or create wallet
      const wallet = await walletRepository.getOrCreateWallet(
        userId,
        currency,
        activeSession
      );

      if (wallet.status !== "active") {
        throw new BadRequestError(`Wallet is currently ${wallet.status}`);
      }

      const balanceBefore = wallet.balance;

      // 3. Atomically credit wallet
      const updatedWallet = await walletRepository.atomicCredit(
        wallet._id,
        numericAmount,
        activeSession
      );

      if (!updatedWallet) {
        throw new Error("Failed to credit wallet balance");
      }

      const balanceAfter = updatedWallet.balance;

      // 4. Create immutable ledger entry
      const ledger = await walletLedgerRepository.createEntry(
        {
          walletId: wallet._id,
          userId,
          type: "credit",
          amount: numericAmount,
          currency: currency.toUpperCase(),
          balanceBefore,
          balanceAfter,
          purpose,
          referenceId,
          idempotencyKey,
          description,
          metadata,
        },
        activeSession
      );

      if (activeSession) {
        await session.commitTransaction();
      }

      return {
        success: true,
        alreadyProcessed: false,
        wallet: updatedWallet,
        ledger,
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }
      throw error;
    } finally {
      session.endSession();
    }
  },

  /**
   * Debits a user's wallet atomically with overdraft protection and ledger audit.
   * Never debits partial amount on insufficient balance.
   */
  async debitWallet({
    userId,
    amount,
    currency = "INR",
    purpose,
    referenceId,
    idempotencyKey,
    description = "",
    metadata = {},
  }) {
    if (!userId) throw new BadRequestError("User ID is required");
    const numericAmount = roundToTwo(amount);
    if (!numericAmount || numericAmount <= 0) {
      throw new BadRequestError("Debit amount must be greater than zero");
    }
    if (!idempotencyKey) {
      throw new BadRequestError("Idempotency key is required for wallet debit");
    }
    if (!referenceId) {
      throw new BadRequestError("Reference ID is required for wallet debit");
    }

    const session = await mongoose.startSession();

    try {
      let isReplicaSet = true;
      try {
        session.startTransaction();
      } catch (e) {
        isReplicaSet = false;
      }

      const activeSession = isReplicaSet ? session : null;

      // 1. Idempotency check
      const existingLedger = await walletLedgerRepository.findByIdempotencyKey(
        idempotencyKey,
        activeSession
      );

      if (existingLedger) {
        if (activeSession) await session.abortTransaction();
        const wallet = await walletRepository.findByUserId(userId);
        return {
          success: true,
          alreadyProcessed: true,
          wallet,
          ledger: existingLedger,
        };
      }

      // 2. Fetch wallet
      const wallet = await walletRepository.findByUserId(userId, activeSession);

      if (!wallet) {
        if (activeSession) await session.abortTransaction();
        return {
          success: false,
          reason: "WALLET_NOT_FOUND",
          message: "Wallet does not exist",
          available: 0,
          required: numericAmount,
        };
      }

      if (wallet.status !== "active") {
        if (activeSession) await session.abortTransaction();
        return {
          success: false,
          reason: "WALLET_INACTIVE",
          message: `Wallet is currently ${wallet.status}`,
          available: wallet.balance,
          required: numericAmount,
        };
      }

      // 3. Pre-check balance before attempting debit (Strict: zero partial debit)
      if (wallet.balance < numericAmount) {
        if (activeSession) await session.abortTransaction();
        return {
          success: false,
          reason: "INSUFFICIENT_FUNDS",
          message: "Insufficient wallet balance",
          available: wallet.balance,
          required: numericAmount,
        };
      }

      const balanceBefore = wallet.balance;

      // 4. Atomic conditional debit (guards against concurrent race conditions)
      const updatedWallet = await walletRepository.atomicDebit(
        wallet._id,
        numericAmount,
        activeSession
      );

      if (!updatedWallet) {
        if (activeSession) await session.abortTransaction();
        return {
          success: false,
          reason: "INSUFFICIENT_FUNDS",
          message: "Insufficient wallet balance due to concurrent transaction",
          available: 0,
          required: numericAmount,
        };
      }

      const balanceAfter = updatedWallet.balance;

      // 5. Create immutable ledger entry
      const ledger = await walletLedgerRepository.createEntry(
        {
          walletId: wallet._id,
          userId,
          type: "debit",
          amount: numericAmount,
          currency: currency.toUpperCase(),
          balanceBefore,
          balanceAfter,
          purpose,
          referenceId,
          idempotencyKey,
          description,
          metadata,
        },
        activeSession
      );

      if (activeSession) {
        await session.commitTransaction();
      }

      return {
        success: true,
        alreadyProcessed: false,
        wallet: updatedWallet,
        ledger,
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }
      throw error;
    } finally {
      session.endSession();
    }
  },

  /**
   * Retrieves paginated ledger history for user
   */
  async getTransactionHistory(userId, { page = 1, limit = 20 } = {}) {
    if (!userId) throw new BadRequestError("User ID is required");
    return await walletLedgerRepository.findLedgerByUserId(userId, {
      page: Number(page) || 1,
      limit: Math.min(100, Number(limit) || 20),
    });
  },
};
