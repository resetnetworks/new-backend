import { jest } from "@jest/globals";
import mongoose from "mongoose";
import crypto from "crypto";
import { walletFundingService } from "../../modules/wallet/services/walletFunding.service.js";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { Transaction } from "../../models/Transaction.js";
import { Counter } from "../../models/Counter.js";
import { razorpay } from "../../utils/razorpay.js";
import { stripe } from "../../utils/stripe.js";

describe("Wallet Funding (Phase 3) - Top-up Initiation & Payment Verification", () => {
  const mockUserId = new mongoose.Types.ObjectId().toString();
  const mockWalletId = new mongoose.Types.ObjectId().toString();
  const mockTransactionId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("1. initiateFunding validates input and creates a pending Transaction and Razorpay order", async () => {
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      userId: mockUserId,
      balance: 100,
    });

    const mockSavedTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      itemId: mockWalletId,
      amount: 500,
      currency: "INR",
      gateway: "razorpay",
      status: "pending",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Transaction, "create").mockResolvedValue(mockSavedTxn);
    jest.spyOn(razorpay.orders, "create").mockResolvedValue({
      id: "order_rzp_mock_123",
      amount: 50000,
      currency: "INR",
    });

    const result = await walletFundingService.initiateFunding({
      userId: mockUserId,
      amount: 500,
      currency: "INR",
      gateway: "razorpay",
    });

    expect(result.success).toBe(true);
    expect(result.gateway).toBe("razorpay");
    expect(result.transactionId).toBe(mockTransactionId);
    expect(result.order.id).toBe("order_rzp_mock_123");
    expect(Transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: mockUserId,
        itemType: "wallet-recharge",
        itemId: mockWalletId,
        amount: 500,
        gateway: "razorpay",
        status: "pending",
        platformFee: 0,
        artistShare: 0,
      })
    );
    expect(mockSavedTxn.razorpayOrderId).toBe("order_rzp_mock_123");
  });

  test("2. initiateFunding rejects amounts less than 1 or invalid gateways", async () => {
    await expect(
      walletFundingService.initiateFunding({
        userId: mockUserId,
        amount: 0,
        gateway: "razorpay",
      })
    ).rejects.toThrow("Recharge amount must be at least 1");

    await expect(
      walletFundingService.initiateFunding({
        userId: mockUserId,
        amount: 100,
        gateway: "bitcoin",
      })
    ).rejects.toThrow("Unsupported payment gateway: bitcoin");
  });

  test("3. completeWalletFunding credits wallet and transitions Transaction from pending to paid", async () => {
    const mockTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      amount: 500,
      currency: "INR",
      gateway: "razorpay",
      status: "pending",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Transaction, "findById").mockResolvedValue(mockTxn);
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 42 });
    jest.spyOn(walletService, "creditWallet").mockResolvedValue({
      success: true,
      alreadyProcessed: false,
      wallet: { _id: mockWalletId, balance: 600 },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 500 },
    });

    const result = await walletFundingService.completeWalletFunding({
      transactionId: mockTransactionId,
      paymentId: "pay_rzp_999",
      gateway: "razorpay",
    });

    expect(result.success).toBe(true);
    expect(result.alreadyProcessed).toBe(false);
    expect(mockTxn.status).toBe("paid");
    expect(mockTxn.invoiceNumber).toContain("INV-");
    expect(mockTxn.paymentId).toBe("pay_rzp_999");
    expect(mockTxn.save).toHaveBeenCalled();
    expect(walletService.creditWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: mockUserId,
        amount: 500,
        purpose: "wallet_funding",
        referenceId: mockTransactionId,
      })
    );
  });

  test("4. completeWalletFunding is idempotent: does not re-credit if Transaction is already paid", async () => {
    const mockAlreadyPaidTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      status: "paid",
      invoiceNumber: "INV-2026-000001",
    };

    jest.spyOn(Transaction, "findById").mockResolvedValue(mockAlreadyPaidTxn);
    const creditWalletSpy = jest.spyOn(walletService, "creditWallet");
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 600,
    });

    const result = await walletFundingService.completeWalletFunding({
      transactionId: mockTransactionId,
      paymentId: "pay_rzp_999",
      gateway: "razorpay",
    });

    expect(result.success).toBe(true);
    expect(result.alreadyProcessed).toBe(true);
    expect(creditWalletSpy).not.toHaveBeenCalled();
  });

  test("5. verifyRazorpayTopup verifies signature correctly and completes funding", async () => {
    process.env.RAZORPAY_KEY_SECRET = "test_rzp_secret";
    const orderId = "order_rzp_verify_1";
    const paymentId = "pay_rzp_verify_1";

    const validSignature = crypto
      .createHmac("sha256", "test_rzp_secret")
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    const mockTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      razorpayOrderId: orderId,
      status: "pending",
      amount: 300,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Transaction, "findOne").mockResolvedValue(mockTxn);
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 43 });
    jest.spyOn(walletService, "creditWallet").mockResolvedValue({
      success: true,
      alreadyProcessed: false,
      wallet: { _id: mockWalletId, balance: 300 },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 300 },
    });

    const result = await walletFundingService.verifyRazorpayTopup({
      userId: mockUserId,
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: validSignature,
    });

    expect(result.success).toBe(true);
    expect(mockTxn.status).toBe("paid");
  });

  test("6. verifyRazorpayTopup throws error on invalid signature", async () => {
    process.env.RAZORPAY_KEY_SECRET = "test_rzp_secret";

    await expect(
      walletFundingService.verifyRazorpayTopup({
        userId: mockUserId,
        razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_1",
        razorpaySignature: "invalid_tampered_signature",
      })
    ).rejects.toThrow("Invalid Razorpay payment signature verification failed");
  });

  test("7. initiateFunding with gateway=stripe creates pending Transaction and PaymentIntent", async () => {
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      userId: mockUserId,
      balance: 100,
    });

    const mockSavedTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      itemId: mockWalletId,
      amount: 500,
      currency: "INR",
      gateway: "stripe",
      status: "pending",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Transaction, "create").mockResolvedValue(mockSavedTxn);
    jest.spyOn(stripe.paymentIntents, "create").mockResolvedValue({
      id: "pi_stripe_mock_123",
      client_secret: "pi_stripe_mock_123_secret_abc",
    });

    const result = await walletFundingService.initiateFunding({
      userId: mockUserId,
      amount: 500,
      currency: "INR",
      gateway: "stripe",
    });

    expect(result.success).toBe(true);
    expect(result.gateway).toBe("stripe");
    expect(result.transactionId).toBe(mockTransactionId);
    expect(result.paymentIntentId).toBe("pi_stripe_mock_123");
    expect(result.clientSecret).toBe("pi_stripe_mock_123_secret_abc");
    expect(mockSavedTxn.paymentIntentId).toBe("pi_stripe_mock_123");
    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 50000,
        currency: "inr",
      })
    );
  });

  test("8. verifyStripeTopup retrieves succeeded PaymentIntent and credits wallet", async () => {
    const mockTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      paymentIntentId: "pi_stripe_verify_1",
      status: "pending",
      amount: 500,
      currency: "INR",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(stripe.paymentIntents, "retrieve").mockResolvedValue({
      id: "pi_stripe_verify_1",
      status: "succeeded",
      amount: 50000,
      amount_received: 50000,
      metadata: {
        userId: mockUserId,
        itemType: "wallet-recharge",
      },
    });
    jest.spyOn(Transaction, "findOne").mockResolvedValue(mockTxn);
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 44 });
    jest.spyOn(walletService, "creditWallet").mockResolvedValue({
      success: true,
      alreadyProcessed: false,
      wallet: { _id: mockWalletId, balance: 600, currency: "INR" },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 500 },
    });

    const result = await walletFundingService.verifyStripeTopup({
      userId: mockUserId,
      paymentIntentId: "pi_stripe_verify_1",
      transactionId: mockTransactionId,
    });

    expect(result.success).toBe(true);
    expect(result.wallet.balance).toBe(600);
    expect(mockTxn.status).toBe("paid");
    expect(mockTxn.paymentIntentId).toBe("pi_stripe_verify_1");
  });

  test("9. verifyStripeTopup rejects incomplete or mismatched PaymentIntents", async () => {
    jest.spyOn(stripe.paymentIntents, "retrieve").mockResolvedValue({
      id: "pi_incomplete_1",
      status: "requires_payment_method",
    });

    await expect(
      walletFundingService.verifyStripeTopup({
        userId: mockUserId,
        paymentIntentId: "pi_incomplete_1",
      })
    ).rejects.toThrow("Stripe payment has not succeeded");
  });

  test("10. initiateFunding in INR previews FX conversion into USD base wallet", async () => {
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      userId: mockUserId,
      balance: 5,
      currency: "USD",
    });

    const mockSavedTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      itemId: mockWalletId,
      amount: 1000,
      currency: "INR",
      gateway: "razorpay",
      status: "pending",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Transaction, "create").mockResolvedValue(mockSavedTxn);
    jest.spyOn(razorpay.orders, "create").mockResolvedValue({
      id: "order_rzp_fx_1",
      amount: 100000,
      currency: "INR",
    });

    const result = await walletFundingService.initiateFunding({
      userId: mockUserId,
      amount: 1000,
      currency: "INR",
      gateway: "razorpay",
    });

    expect(result.currency).toBe("INR");
    expect(result.walletCurrency).toBe("USD");
    expect(result.creditedAmount).toBe(10.61);
    expect(result.fxRate).toBe(0.010607);
    expect(Transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 1000,
        currency: "INR",
        metadata: expect.objectContaining({
          walletCurrency: "USD",
          creditedAmount: 10.61,
          creditedCurrency: "USD",
        }),
      })
    );
  });

  test("11. completeWalletFunding converts paid INR transaction into USD credit for USD wallet", async () => {
    const mockTxn = {
      _id: mockTransactionId,
      userId: mockUserId,
      itemType: "wallet-recharge",
      amount: 1000,
      currency: "INR",
      gateway: "stripe",
      status: "pending",
      metadata: {
        walletCurrency: "USD",
      },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Transaction, "findById").mockResolvedValue(mockTxn);
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 45 });
    jest.spyOn(walletService, "creditWallet").mockResolvedValue({
      success: true,
      alreadyProcessed: false,
      wallet: { _id: mockWalletId, balance: 15.61, currency: "USD" },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 10.61, currency: "USD" },
    });

    const result = await walletFundingService.completeWalletFunding({
      transactionId: mockTransactionId,
      paymentId: "pi_fx_1",
      gateway: "stripe",
    });

    expect(result.success).toBe(true);
    expect(walletService.creditWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 10.61,
        currency: "USD",
        metadata: expect.objectContaining({
          originalAmount: 1000,
          originalCurrency: "INR",
          creditedAmount: 10.61,
          creditedCurrency: "USD",
        }),
      })
    );
  });
});
