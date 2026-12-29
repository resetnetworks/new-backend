import mongoose from "mongoose";
import { DEFAULT_WALLET_CURRENCY, SUPPORTED_CURRENCY_CODES } from "../domain/money.js";

const walletSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      immutable: true,
      index: true,
    },

    balance: {
      type: Number,
      required: true,
      default: 0,
      min: [0, "Wallet balance cannot be negative"],
      validate: {
        validator: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
        message: "Wallet balance must be a finite non-negative number",
      },
    },

    balanceMinor: {
      type: Number,
      default: 0,
      min: [0, "Wallet minor balance cannot be negative"],
      validate: {
        validator: (v) => v === null || v === undefined || (Number.isSafeInteger(v) && v >= 0),
        message: "Wallet minor balance must be a non-negative integer",
      },
    },

    currency: {
      type: String,
      required: true,
      default: DEFAULT_WALLET_CURRENCY,
      uppercase: true,
      immutable: true,
      enum: SUPPORTED_CURRENCY_CODES,
    },

    status: {
      type: String,
      enum: ["active", "frozen", "closed"],
      default: "active",
      index: true,
    },

    version: {
      type: Number,
      default: 0,
    },

    autoTopup: {
      enabled: {
        type: Boolean,
        default: false,
      },
      threshold: {
        type: Number,
        default: 0,
      },
      amount: {
        type: Number,
        default: 0,
      },
      paymentMethodId: {
        type: String,
        default: null,
      },
      gateway: {
        type: String,
        enum: ["stripe", "razorpay", null],
        default: null,
      },
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

walletSchema.index({ userId: 1, status: 1 });
walletSchema.index({ userId: 1, currency: 1 }, { unique: true });

export const Wallet =
  mongoose.models.Wallet || mongoose.model("Wallet", walletSchema);
