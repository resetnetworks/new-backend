import mongoose from "mongoose";

const walletSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },

    balance: {
      type: Number,
      required: true,
      default: 0,
      min: [0, "Wallet balance cannot be negative"],
    },

    currency: {
      type: String,
      required: true,
      default: "INR",
      uppercase: true,
      enum: ["INR", "USD", "EUR", "GBP"],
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

export const Wallet =
  mongoose.models.Wallet || mongoose.model("Wallet", walletSchema);
