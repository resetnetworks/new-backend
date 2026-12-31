import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { walletRenewalService } from "../../modules/wallet/services/walletRenewal.service.js";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { Subscription } from "../../models/Subscription.js";
import { Transaction } from "../../models/Transaction.js";
import { Artist } from "../../models/Artist.js";
import { User } from "../../models/User.js";
import { Counter } from "../../models/Counter.js";
import { ArtistLedger } from "../../modules/artist-payout/models/ArtistLedger.js";
import { ArtistBalance } from "../../modules/artist-payout/models/ArtistBalance.js";
import { stripe } from "../../utils/stripe.js";
import {
  getSubscriptionPreference,
  updateSubscriptionPreference,
} from "../../modules/wallet/controllers/walletSubscription.controller.js";

describe("Wallet Gateway Fallback Renewal Engine (Phase 6)", () => {
  const mockUserId = new mongoose.Types.ObjectId().toString();
  const mockArtistId = new mongoose.Types.ObjectId().toString();
  const mockSubscriptionId = new mongoose.Types.ObjectId().toString();
  const mockWalletId = new mongoose.Types.ObjectId().toString();

  const mockArtist = {
    _id: mockArtistId,
    name: "Independent Artist",
    subscriptionPlans: [
      {
        cycle: "1m",
        basePrice: { currency: "INR", amount: 199 },
      },
    ],
  };

  const mockUser = {
    _id: mockUserId,
    email: "listener@example.com",
    name: "Music Lover",
    stripeCustomerId: "cus_mock_fallback_123",
  };

  let mockSession;

  beforeEach(() => {
    mockSession = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      abortTransaction: jest.fn(),
      endSession: jest.fn(),
      inTransaction: jest.fn().mockReturnValue(false),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValue(mockSession);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("1. Successfully charges Stripe off-session in full when wallet balance is insufficient & authorization exists (Zero partial debit)", async () => {
    const originalValidUntil = new Date("2026-11-20T00:00:00.000Z");

    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      fallbackGateway: "stripe",
      fallbackPaymentMethodId: "pm_card_recurring_auth",
      validUntil: originalValidUntil,
      failedRenewalAttempts: 0,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null);
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(User, "findById").mockResolvedValue(mockUser);

    // Wallet has insufficient funds (50 < 199)
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 50,
      currency: "INR",
    });

    const debitSpy = jest.spyOn(walletService, "debitWallet");

    // Stripe off-session payment succeeds
    const stripeSpy = jest.spyOn(stripe.paymentIntents, "create").mockResolvedValue({
      id: "pi_off_session_mock_success",
      status: "succeeded",
      amount: 19900,
      currency: "inr",
    });

    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 301 });
    const createTxnSpy = jest.spyOn(Transaction, "create").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "paid",
      gateway: "stripe",
      paymentSource: "gateway",
    });

    jest.spyOn(ArtistLedger, "create").mockResolvedValue([]);
    jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});
    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(true);
    expect(result.renewed).toBe(true);
    expect(result.method).toBe("gateway_fallback");
    expect(result.gateway).toBe("stripe");

    // Strict zero partial debit rule: walletService.debitWallet MUST NOT be called!
    expect(debitSpy).not.toHaveBeenCalled();

    // Verify Stripe charged full amount with off-session recurring mandate
    expect(stripeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 19900,
        currency: "inr",
        customer: "cus_mock_fallback_123",
        payment_method: "pm_card_recurring_auth",
        off_session: true,
        confirm: true,
      })
    );

    // Verify paid transaction recorded
    expect(createTxnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 199,
        gateway: "stripe",
        paymentSource: "gateway",
        status: "paid",
        paymentIntentId: "pi_off_session_mock_success",
      })
    );

    // Verify subscription validity extended
    expect(mockSub.validUntil.getTime()).toBeGreaterThan(originalValidUntil.getTime());
    expect(mockSub.status).toBe("active");
    expect(mockSub.failedRenewalAttempts).toBe(0);
    expect(mockSub.save).toHaveBeenCalled();
  });

  test("2. When Stripe fallback payment fails (declined), wallet balance remains untouched and failure is recorded", async () => {
    const originalValidUntil = new Date("2026-11-20T00:00:00.000Z");

    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      fallbackGateway: "stripe",
      fallbackPaymentMethodId: "pm_card_declined",
      validUntil: originalValidUntil,
      failedRenewalAttempts: 0,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null);
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(User, "findById").mockResolvedValue(mockUser);

    // Wallet has insufficient funds
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 10,
      currency: "INR",
    });

    const debitSpy = jest.spyOn(walletService, "debitWallet");

    // Stripe charge rejects with card declined
    jest.spyOn(stripe.paymentIntents, "create").mockRejectedValue(
      new Error("Your card has insufficient funds / card declined.")
    );

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(false);
    expect(result.reason).toBe("GATEWAY_FALLBACK_FAILED");
    expect(result.error).toContain("card declined");

    // Zero partial debit verification
    expect(debitSpy).not.toHaveBeenCalled();

    // Verify failure counter incremented
    expect(mockSub.failedRenewalAttempts).toBe(1);
    expect(mockSub.save).toHaveBeenCalled();
  });

  test("3. Refuses to make unauthorized gateway charges if fallbackPaymentMethodId is missing (Per Requirement 5)", async () => {
    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      fallbackGateway: "stripe",
      fallbackPaymentMethodId: null, // No saved mandate!
      validUntil: new Date("2026-11-20T00:00:00.000Z"),
      failedRenewalAttempts: 0,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null);
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);

    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 0,
      currency: "INR",
    });

    const stripeSpy = jest.spyOn(stripe.paymentIntents, "create");
    const debitSpy = jest.spyOn(walletService, "debitWallet");

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(false);
    expect(result.reason).toBe("NO_RECURRING_AUTHORIZATION");
    expect(result.message).toContain("No saved recurring authorization");

    // Neither Stripe nor Wallet was charged!
    expect(stripeSpy).not.toHaveBeenCalled();
    expect(debitSpy).not.toHaveBeenCalled();
    expect(mockSub.failedRenewalAttempts).toBe(1);
  });

  test("4. Safely rejects Razorpay fallback without an authorized recurring e-mandate", async () => {
    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      fallbackGateway: "razorpay",
      fallbackPaymentMethodId: "order_rzp_mock",
      validUntil: new Date("2026-11-20T00:00:00.000Z"),
      failedRenewalAttempts: 0,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null);
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);

    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 0,
      currency: "INR",
    });

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(false);
    expect(result.reason).toBe("NO_RECURRING_AUTHORIZATION");
    expect(result.message).toContain("e-mandate");
  });

  test("5. GET /api/subscriptions/artist/:artistId/preference returns renewal preference", async () => {
    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      paymentSource: "wallet",
      fallbackGateway: "stripe",
      fallbackPaymentMethodId: "pm_mock_123",
      cycle: "1m",
      validUntil: new Date(),
      status: "active",
    };

    jest.spyOn(Subscription, "findOne").mockResolvedValue(mockSub);

    const req = {
      user: { _id: mockUserId },
      params: { artistId: mockArtistId },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await getSubscriptionPreference(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          paymentSource: "wallet",
          fallbackGateway: "stripe",
          hasFallbackAuthorization: true,
          fallbackPaymentMethodId: "pm_mock_123",
        }),
      })
    );
  });

  test("6. PUT /api/subscriptions/artist/:artistId/preference updates fallback preferences and validates gateway", async () => {
    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      paymentSource: "wallet",
      fallbackGateway: null,
      fallbackPaymentMethodId: null,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findOne").mockResolvedValue(mockSub);

    // Invalid gateway test
    const invalidReq = {
      user: { _id: mockUserId },
      params: { artistId: mockArtistId },
      body: { fallbackGateway: "bitcoin" },
    };
    const invalidRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await updateSubscriptionPreference(invalidReq, invalidRes);
    expect(invalidRes.status).toHaveBeenCalledWith(400);

    // Valid update test
    const validReq = {
      user: { _id: mockUserId },
      params: { artistId: mockArtistId },
      body: {
        paymentSource: "wallet",
        fallbackGateway: "stripe",
        fallbackPaymentMethodId: "pm_valid_card_token",
      },
    };
    const validRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await updateSubscriptionPreference(validReq, validRes);
    expect(validRes.status).toHaveBeenCalledWith(200);
    expect(mockSub.fallbackGateway).toBe("stripe");
    expect(mockSub.fallbackPaymentMethodId).toBe("pm_valid_card_token");
    expect(mockSub.save).toHaveBeenCalled();
  });
});
