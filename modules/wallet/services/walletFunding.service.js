import crypto from "crypto";
import { Transaction } from "../../../models/Transaction.js";
import { walletService } from "./wallet.service.js";
import { createRazorpayOrder } from "../../../utils/razorpay.js";
import { createStripePaymentIntent, stripe } from "../../../utils/stripe.js";
import { getNextInvoiceNumber } from "../../../utils/invoiceNumber.js";
import { BadRequestError, NotFoundError } from "../../../errors/index.js";
import { normalizeCurrency, parseMonetaryAmount } from "../domain/money.js";

export const walletFundingService = {
  /**
   * Initiates a wallet top-up order with the specified payment gateway.
   */
  async initiateFunding({ userId, amount, currency = "INR", gateway = "razorpay" }) {
    if (!userId) throw new BadRequestError("User ID is required");

    const selectedCurrency = normalizeCurrency(currency, { defaultCurrency: "INR" });
    const parsed = parseMonetaryAmount(amount, selectedCurrency, { allowZero: true });
    if (parsed.majorAmount < 1) {
      throw new BadRequestError("Recharge amount must be at least 1");
    }
    const parsedAmount = parsed.majorAmount;

    const selectedGateway = (gateway || "razorpay").toLowerCase();

    if (!["razorpay", "stripe", "paypal"].includes(selectedGateway)) {
      throw new BadRequestError(`Unsupported payment gateway: ${gateway}`);
    }

    const wallet = await walletService.getWallet(userId);

    // 1. Create a pending Transaction record
    const transaction = await Transaction.create({
      userId,
      itemType: "wallet-recharge",
      itemId: wallet._id,
      amount: parsedAmount,
      currency: selectedCurrency,
      gateway: selectedGateway,
      status: "pending",
      platformFee: 0,
      artistShare: 0,
      paymentSource: "gateway",
      metadata: {
        walletId: wallet._id.toString(),
      },
    });

    // 2. Gateway-specific order creation
    if (selectedGateway === "razorpay") {
      const razorpayOrder = await createRazorpayOrder(
        parsedAmount,
        userId.toString(),
        "wallet-recharge",
        wallet._id.toString(),
        { transactionId: transaction._id.toString() },
        selectedCurrency
      );

      transaction.razorpayOrderId = razorpayOrder.id;
      await transaction.save();

      return {
        success: true,
        gateway: "razorpay",
        transactionId: transaction._id,
        order: razorpayOrder,
      };
    }

    if (selectedGateway === "stripe") {
      const paymentIntent = await createStripePaymentIntent(
        parsedAmount,
        userId.toString(),
        {
          itemType: "wallet-recharge",
          itemId: wallet._id.toString(),
          transactionId: transaction._id.toString(),
        },
        selectedCurrency.toLowerCase()
      );

      transaction.paymentIntentId = paymentIntent.id;
      await transaction.save();

      return {
        success: true,
        gateway: "stripe",
        transactionId: transaction._id,
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        amount: parsedAmount,
        currency: selectedCurrency,
      };
    }

    throw new BadRequestError(`Gateway ${selectedGateway} not fully configured for wallet top-up`);
  },

  /**
   * Confirms payment and credits the user's wallet.
   * Completely idempotent.
   */
  async completeWalletFunding({ transactionId, paymentId, gateway = "razorpay" }) {
    if (!transactionId) {
      throw new BadRequestError("Transaction ID is required to complete funding");
    }

    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      throw new NotFoundError("Transaction not found");
    }

    if (transaction.itemType !== "wallet-recharge") {
      throw new BadRequestError("Transaction is not a wallet recharge");
    }

    // Idempotency: if already paid, return existing state
    if (transaction.status === "paid") {
      const wallet = await walletService.getWallet(transaction.userId);
      return {
        success: true,
        alreadyProcessed: true,
        transaction,
        wallet,
      };
    }

    // Assign sequence invoice number for the deposit
    const invoiceNumber = await getNextInvoiceNumber();

    // Atomically credit the wallet with full ledger tracking
    const creditResult = await walletService.creditWallet({
      userId: transaction.userId,
      amount: transaction.amount,
      currency: transaction.currency || "INR",
      purpose: "wallet_funding",
      referenceId: transaction._id.toString(),
      idempotencyKey: `topup_${gateway}_${paymentId || transaction._id.toString()}`,
      description: `Wallet top-up via ${gateway.toUpperCase()}`,
      metadata: {
        transactionId: transaction._id.toString(),
        gateway,
        paymentId,
      },
    });

    transaction.status = "paid";
    transaction.invoiceNumber = invoiceNumber;
    transaction.paidAt = new Date();
    transaction.walletLedgerId = creditResult.ledger?._id;

    if (paymentId) {
      if (gateway === "stripe") transaction.paymentIntentId = paymentId;
      if (gateway === "razorpay") transaction.paymentId = paymentId;
    }

    await transaction.save();

    return {
      success: true,
      alreadyProcessed: false,
      transaction,
      wallet: creditResult.wallet,
      ledger: creditResult.ledger,
    };
  },

  /**
   * Cryptographically verifies Razorpay payment signature before crediting wallet.
   */
  async verifyRazorpayTopup({ userId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw new BadRequestError("Missing required Razorpay verification parameters");
    }

    const secret = process.env.RAZORPAY_KEY_SECRET || "rzp_secret_placeholder";
    const body = `${razorpayOrderId}|${razorpayPaymentId}`;
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(body)
      .digest("hex");

    if (expectedSignature !== razorpaySignature) {
      throw new BadRequestError("Invalid Razorpay payment signature verification failed");
    }

    const transaction = await Transaction.findOne({
      razorpayOrderId,
      userId,
      itemType: "wallet-recharge",
    });

    if (!transaction) {
      throw new NotFoundError("Matching recharge transaction not found");
    }

    return await this.completeWalletFunding({
      transactionId: transaction._id,
      paymentId: razorpayPaymentId,
      gateway: "razorpay",
    });
  },

  /**
   * Verifies a Stripe PaymentIntent directly with Stripe API before crediting wallet.
   * Mirrors verifyRazorpayTopup so local/instant confirmation works without waiting for webhooks.
   */
  async verifyStripeTopup({ userId, paymentIntentId, transactionId = null }) {
    if (!paymentIntentId) {
      throw new BadRequestError("Missing required Stripe paymentIntentId");
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (!paymentIntent || paymentIntent.status !== "succeeded") {
      throw new BadRequestError(
        `Stripe payment has not succeeded (status: ${paymentIntent?.status || "unknown"})`
      );
    }

    if (
      paymentIntent.metadata?.userId &&
      paymentIntent.metadata.userId !== userId.toString()
    ) {
      throw new BadRequestError("Stripe payment does not belong to the authenticated user");
    }

    if (
      paymentIntent.metadata?.itemType &&
      paymentIntent.metadata.itemType !== "wallet-recharge"
    ) {
      throw new BadRequestError("Stripe payment is not a wallet recharge");
    }

    const query = {
      paymentIntentId,
      userId,
      itemType: "wallet-recharge",
    };
    if (transactionId) {
      query._id = transactionId;
    }

    const transaction = await Transaction.findOne(query);
    if (!transaction) {
      throw new NotFoundError("Matching Stripe recharge transaction not found");
    }

    const expectedCurrency = (transaction.currency || "INR").toLowerCase();
    const zeroDecimalCurrencies = ["jpy", "krw", "vnd", "huf"];
    const expectedMinorAmount = zeroDecimalCurrencies.includes(expectedCurrency)
      ? Math.round(Number(transaction.amount))
      : Math.round(Number(transaction.amount) * 100);
    const paidMinorAmount = paymentIntent.amount_received ?? paymentIntent.amount;

    if (paidMinorAmount !== undefined && paidMinorAmount < expectedMinorAmount) {
      throw new BadRequestError("Stripe paid amount is less than the recharge amount");
    }

    return await this.completeWalletFunding({
      transactionId: transaction._id,
      paymentId: paymentIntentId,
      gateway: "stripe",
    });
  },
};
