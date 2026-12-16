import mongoose from "mongoose";
import {
  SUPPORTED_CURRENCY_CODES,
  WALLET_ENTRY_TYPES,
  WALLET_PURPOSES,
  parseMonetaryAmount,
} from "../domain/money.js";

const walletLedgerSchema = new mongoose.Schema(
  {
    walletId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Wallet",
      required: true,
      immutable: true,
      index: true,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
      index: true,
    },

    type: {
      type: String,
      enum: WALLET_ENTRY_TYPES,
      required: true,
      immutable: true,
    },

    amount: {
      type: Number,
      required: true,
      immutable: true,
      min: [0.01, "Amount must be greater than zero"],
      validate: {
        validator: (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
        message: "Amount must be a finite positive number",
      },
    },

    amountMinor: {
      type: Number,
      immutable: true,
      min: [1, "Amount in minor units must be at least 1"],
    },

    currency: {
      type: String,
      required: true,
      uppercase: true,
      immutable: true,
      enum: SUPPORTED_CURRENCY_CODES,
    },

    balanceBefore: {
      type: Number,
      required: true,
      immutable: true,
      min: [0, "balanceBefore cannot be negative"],
    },

    balanceBeforeMinor: {
      type: Number,
      immutable: true,
      min: [0, "balanceBeforeMinor cannot be negative"],
    },

    balanceAfter: {
      type: Number,
      required: true,
      immutable: true,
      min: [0, "balanceAfter cannot be negative"],
    },

    balanceAfterMinor: {
      type: Number,
      immutable: true,
      min: [0, "balanceAfterMinor cannot be negative"],
    },

    purpose: {
      type: String,
      enum: WALLET_PURPOSES,
      required: true,
      immutable: true,
    },

    referenceId: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
      index: true,
    },

    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      unique: true,
      immutable: true,
      index: true,
    },

    description: {
      type: String,
      trim: true,
      immutable: true,
    },

    metadata: {
      type: Object,
      default: {},
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

walletLedgerSchema.index({ walletId: 1, createdAt: -1 });
walletLedgerSchema.index({ userId: 1, createdAt: -1 });
walletLedgerSchema.index({ userId: 1, idempotencyKey: 1 });

/**
 * Auto-populate minor unit audit fields & enforce balanceBefore/balanceAfter consistency before validation.
 */
walletLedgerSchema.pre("validate", function (next) {
  if (!this.isNew) {
    return next(new Error("WalletLedger entries are immutable and cannot be modified"));
  }

  try {
    if (this.currency && typeof this.amount === "number" && typeof this.balanceBefore === "number" && typeof this.balanceAfter === "number") {
      const parsedAmount = parseMonetaryAmount(this.amount, this.currency);
      const parsedBefore = parseMonetaryAmount(this.balanceBefore, this.currency, { allowZero: true });
      const parsedAfter = parseMonetaryAmount(this.balanceAfter, this.currency, { allowZero: true });

      if (this.amountMinor === undefined) this.amountMinor = parsedAmount.minorUnits;
      if (this.balanceBeforeMinor === undefined) this.balanceBeforeMinor = parsedBefore.minorUnits;
      if (this.balanceAfterMinor === undefined) this.balanceAfterMinor = parsedAfter.minorUnits;

      if (this.type === "credit" && parsedBefore.minorUnits + parsedAmount.minorUnits !== parsedAfter.minorUnits) {
        return next(new Error("Ledger invariant violation: credit balanceAfter !== balanceBefore + amount"));
      }
      if (this.type === "debit" && parsedBefore.minorUnits - parsedAmount.minorUnits !== parsedAfter.minorUnits) {
        return next(new Error("Ledger invariant violation: debit balanceAfter !== balanceBefore - amount"));
      }
    }
    return next();
  } catch (err) {
    return next(err);
  }
});

/**
 * Enforce strict immutability: reject any updates or deletions on WalletLedger documents.
 */
walletLedgerSchema.pre("save", function (next) {
  if (!this.isNew) {
    return next(new Error("WalletLedger entries are immutable and cannot be updated"));
  }
  return next();
});

const rejectLedgerMutation = function (next) {
  return next(new Error("WalletLedger is append-only and immutable"));
};

walletLedgerSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne"], rejectLedgerMutation);
walletLedgerSchema.pre(["deleteOne", "deleteMany", "findOneAndDelete"], rejectLedgerMutation);

export const WalletLedger =
  mongoose.models.WalletLedger ||
  mongoose.model("WalletLedger", walletLedgerSchema);
