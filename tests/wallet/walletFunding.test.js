import { jest } from "@jest/globals";
import mongoose from "mongoose";
import crypto from "crypto";
import { walletFundingService } from "../../modules/wallet/services/walletFunding.service.js";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { Transaction } from "../../models/Transaction.js";
import { Counter } from "../../models/Counter.js";
import { razorpay } from "../../utils/razorpay.js";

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
});
