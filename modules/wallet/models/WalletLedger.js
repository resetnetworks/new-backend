import mongoose from "mongoose";

const walletLedgerSchema = new mongoose.Schema(
  {
    walletId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Wallet",
      required: true,
      index: true,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    type: {
      type: String,
      enum: ["credit", "debit"],
      required: true,
    },

    amount: {
      type: Number,
      required: true,
      min: [0.01, "Amount must be greater than zero"],
    },

    currency: {
      type: String,
      required: true,
      uppercase: true,
    },

    balanceBefore: {
      type: Number,
      required: true,
    },

    balanceAfter: {
      type: Number,
      required: true,
    },

    purpose: {
      type: String,
      enum: [
        "wallet_funding",
        "artist_subscription",
        "subscription_renewal",
        "refund",
        "adjustment",
      ],
      required: true,
    },

    referenceId: {
      type: String,
      required: true,
      index: true,
    },

    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    description: {
      type: String,
      trim: true,
    },

    metadata: {
      type: Object,
      default: {},
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

walletLedgerSchema.index({ walletId: 1, createdAt: -1 });
walletLedgerSchema.index({ userId: 1, createdAt: -1 });

export const WalletLedger =
  mongoose.models.WalletLedger ||
  mongoose.model("WalletLedger", walletLedgerSchema);
