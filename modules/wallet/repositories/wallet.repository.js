import { Wallet } from "../models/Wallet.js";
import {
  assertValidObjectId,
  CURRENCY_CONFIG,
  DEFAULT_WALLET_CURRENCY,
  normalizeCurrency,
  parseMonetaryAmount,
} from "../domain/money.js";

export const walletRepository = {
  async findByUserId(userId, session = null) {
    assertValidObjectId(userId, "User ID");
    const query = Wallet.findOne({ userId });
    if (session) query.session(session);
    return await query;
  },

  async findById(walletId, session = null) {
    assertValidObjectId(walletId, "Wallet ID");
    const query = Wallet.findById(walletId);
    if (session) query.session(session);
    return await query;
  },

  /**
   * Race-safe & transaction-safe wallet retrieval or creation.
   * Uses atomic findOneAndUpdate ($setOnInsert) with duplicate-key recovery.
   */
  async getOrCreateWallet(userId, currency = DEFAULT_WALLET_CURRENCY, session = null) {
    assertValidObjectId(userId, "User ID");
    const normalizedCurrency = normalizeCurrency(currency);

    const existing = await this.findByUserId(userId, session);
    if (existing) {
      return existing;
    }

    const options = {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    };

    try {
      return await Wallet.findOneAndUpdate(
        { userId },
        {
          $setOnInsert: {
            userId,
            currency: normalizedCurrency,
            balance: 0,
            balanceMinor: 0,
            status: "active",
            version: 0,
          },
        },
        options
      );
    } catch (error) {
      if (error?.code === 11000) {
        // Inside an active transaction, duplicate-key aborts the snapshot; signal retry.
        if (session && typeof session.inTransaction === "function" && session.inTransaction()) {
          error.isTransientWalletCreationConflict = true;
          throw error;
        }
        const concurrentWallet = await this.findByUserId(userId, session);
        if (concurrentWallet) {
          return concurrentWallet;
        }
      }
      throw error;
    }
  },

  /**
   * Atomic decrement with overdraft protection and exact integer minor-unit math.
   * Returns updated document, or null if insufficient balance, currency mismatch, or inactive wallet.
   */
  async atomicDebit(walletId, amount, session = null, expectedCurrency = null) {
    assertValidObjectId(walletId, "Wallet ID");
    const currencyCode = expectedCurrency
      ? normalizeCurrency(expectedCurrency)
      : DEFAULT_WALLET_CURRENCY;
    const { minorUnits, scale } = parseMonetaryAmount(amount, currencyCode);

    const currentMinorExpr = {
      $ifNull: [
        "$balanceMinor",
        { $toLong: { $round: [{ $multiply: ["$balance", scale] }, 0] } },
      ],
    };

    const filter = {
      _id: walletId,
      status: "active",
      ...(expectedCurrency ? { currency: currencyCode } : {}),
      $expr: {
        $gte: [currentMinorExpr, minorUnits],
      },
    };

    const nextMinorExpr = { $subtract: [currentMinorExpr, minorUnits] };

    const updatePipeline = [
      {
        $set: {
          balanceMinor: nextMinorExpr,
          balance: { $divide: [nextMinorExpr, scale] },
          version: { $add: [{ $ifNull: ["$version", 0] }, 1] },
          updatedAt: "$$NOW",
        },
      },
    ];

    const options = { new: true };
    if (session) options.session = session;

    return await Wallet.findOneAndUpdate(filter, updatePipeline, options);
  },

  /**
   * Atomic increment for wallet credits using exact integer minor-unit arithmetic.
   * Returns updated document, or null if wallet not found, currency mismatch, or inactive.
   */
  async atomicCredit(walletId, amount, session = null, expectedCurrency = null) {
    assertValidObjectId(walletId, "Wallet ID");
    const currencyCode = expectedCurrency
      ? normalizeCurrency(expectedCurrency)
      : DEFAULT_WALLET_CURRENCY;
    const { minorUnits, scale } = parseMonetaryAmount(amount, currencyCode);

    const currentMinorExpr = {
      $ifNull: [
        "$balanceMinor",
        { $toLong: { $round: [{ $multiply: ["$balance", scale] }, 0] } },
      ],
    };

    const filter = {
      _id: walletId,
      status: "active",
      ...(expectedCurrency ? { currency: currencyCode } : {}),
    };

    const nextMinorExpr = { $add: [currentMinorExpr, minorUnits] };

    const updatePipeline = [
      {
        $set: {
          balanceMinor: nextMinorExpr,
          balance: { $divide: [nextMinorExpr, scale] },
          version: { $add: [{ $ifNull: ["$version", 0] }, 1] },
          updatedAt: "$$NOW",
        },
      },
    ];

    const options = { new: true };
    if (session) options.session = session;

    return await Wallet.findOneAndUpdate(filter, updatePipeline, options);
  },
};
