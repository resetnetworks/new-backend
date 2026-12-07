import mongoose from "mongoose";

const transactionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    itemType: {
      type: String,
      enum: ["song", "album", "artist-subscription", "wallet-recharge"],
      required: true,
    },

    itemId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },

    artistId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Artist",
    },

    gateway: {
      type: String,
      enum: ["stripe", "razorpay", "paypal", "wallet"],
      required: true,
    },

    paymentSource: {
      type: String,
      enum: ["gateway", "wallet", "direct_gateway"],
      default: "gateway",
    },

    walletLedgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WalletLedger",
    },

    amount: { type: Number, required: true },
    amountUSD: { type: Number },

    exchangeRate: {
      type: Number,
      min: 0,
    },

    exchangeRateSource: {
      type: String,
      enum: ["static", "provider", "manual"],
      default: "static",
    },

    exchangeRateAt: {
      type: Date,
    },

    currency: { type: String, required: true },
    
    

    platformFee: { type: Number, required: true },
    artistShare: { type: Number, required: true },

    isTrialPeriod: {
      type: Boolean,
      default: false,
    },

    status: {
      type: String,
      enum: ["pending", "paid", "failed"],
      default: "pending",
    },
    
    originalAmount: {
      type: Number,
    },

    discountAmount: {
      type: Number,
      default: 0,
    },

    coupon: {
    couponId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Coupon",
    },

    code: String,

    discountType: String,

    discountValue: Number,

    discountAmount: Number,

    originalAmount: Number,

    finalAmount: Number,
},

    paymentIntentId: String,      // Stripe
    razorpayOrderId: String,      // Razorpay
    paymentId: String,            // Razorpay payment ID (pay_xxx)
    razorpayInvoiceId: String,    // Razorpay invoice ID (inv_xxx)
    stripeSubscriptionId: String, // Stripe recurring
    paypalOrderId: String,

    invoiceNumber: String,
    
    stripeSessionId: String,     // required for payments from stripe
    stripeInvoiceId: String,     // required for payments from stripe
    
    processing: {
    earnings: {
    status: {
      type: String,
      enum: ["pending", "done", "failed"],
      default: "pending",
    },
    lastAttemptAt: Date,
    error: String,
  },

  userUpdate: {
    status: {
      type: String,
      enum: ["pending", "done", "failed"],
      default: "pending",
    },
    lastAttemptAt: Date,
    error: String,
  },

  invoice: {
    status: {
      type: String,
      enum: ["pending", "sent", "failed"],
      default: "pending",
    },
    lastAttemptAt: Date,
    error: String,
  },
},

    metadata: { type: Object, default: {} },
  },
  { timestamps: true }
);

/* ======================================================
   INDEXES (PRODUCTION CRITICAL)
   ====================================================== */

// 🔹 User purchase history & dashboards
transactionSchema.index({ userId: 1, createdAt: -1 });

// 🔹 Artist revenue & admin analytics
transactionSchema.index({ artistId: 1, status: 1, createdAt: -1 });

// 🔹 Item-level lookups (song / album / subscription)
transactionSchema.index({ itemType: 1, itemId: 1 });

// 🔹 Webhook idempotency & fast gateway lookups
transactionSchema.index({ paymentIntentId: 1 }, { sparse: true });
transactionSchema.index({ razorpayOrderId: 1 }, { sparse: true });
transactionSchema.index({ paymentId: 1 }, { sparse: true });
transactionSchema.index({ razorpayInvoiceId: 1 }, { sparse: true });
transactionSchema.index({ paypalOrderId: 1 }, { sparse: true });
transactionSchema.index({ stripeSubscriptionId: 1 }, { sparse: true });

// 🔹 Status-based scans (pending → paid → failed)
transactionSchema.index({ status: 1, createdAt: -1 });

// 🔹 Invoice / accounting audits
transactionSchema.index({ invoiceNumber: 1 }, { sparse: true });

transactionSchema.index({ stripeSessionId: 1 }, { sparse: true });
transactionSchema.index({ stripeInvoiceId: 1 }, { sparse: true });

export const Transaction =
  mongoose.models.Transaction ||
  mongoose.model("Transaction", transactionSchema);
