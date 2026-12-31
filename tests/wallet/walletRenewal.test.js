import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { walletRenewalService } from "../../modules/wallet/services/walletRenewal.service.js";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { Subscription } from "../../models/Subscription.js";
import { Transaction } from "../../models/Transaction.js";
import { Artist } from "../../models/Artist.js";
import { Counter } from "../../models/Counter.js";
import { ArtistLedger } from "../../modules/artist-payout/models/ArtistLedger.js";
import { ArtistBalance } from "../../modules/artist-payout/models/ArtistBalance.js";

describe("Wallet Renewal Engine (Phase 5) - Scheduled Renewals & Concurrency", () => {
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
      {
        cycle: "3m",
        basePrice: { currency: "INR", amount: 499 },
      },
    ],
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

  test("1. Successfully renews subscription when wallet balance is sufficient", async () => {
    const originalValidUntil = new Date("2026-11-20T00:00:00.000Z");

    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      validUntil: originalValidUntil,
      failedRenewalAttempts: 0,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null); // No previous duplicate renewal txn
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 400, // sufficient for 199
      currency: "INR",
    });

    const mockDebitResult = {
      success: true,
      wallet: { _id: mockWalletId, balance: 201 },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 199 },
    };
    jest.spyOn(walletService, "debitWallet").mockResolvedValue(mockDebitResult);
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 201 });
    jest.spyOn(Transaction, "create").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "paid",
    });

    const ledgerCreateSpy = jest.spyOn(ArtistLedger, "create").mockResolvedValue([]);
    const balanceUpdateSpy = jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});
    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(true);
    expect(result.renewed).toBe(true);
    expect(result.method).toBe("wallet");
    expect(result.remainingBalance).toBe(201);

    // Verify wallet debit was called with purpose "subscription_renewal"
    expect(walletService.debitWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: mockUserId,
        amount: 199,
        currency: "INR",
        purpose: "subscription_renewal",
        referenceId: mockSubscriptionId,
      })
    );

    // Verify artist earnings credited
    expect(ledgerCreateSpy).toHaveBeenCalled();
    expect(balanceUpdateSpy).toHaveBeenCalled();

    // Verify validity was extended by 30 days
    expect(mockSub.validUntil.getTime()).toBeGreaterThan(originalValidUntil.getTime());
    expect(mockSub.failedRenewalAttempts).toBe(0);
    expect(mockSub.save).toHaveBeenCalled();
  });

  test("2. Fails renewal and performs ZERO partial debit when wallet balance is insufficient", async () => {
    const originalValidUntil = new Date("2026-11-15T00:00:00.000Z");

    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      validUntil: originalValidUntil,
      failedRenewalAttempts: 0,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null);
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 50, // insufficient for 199
      currency: "INR",
    });

    const debitSpy = jest.spyOn(walletService, "debitWallet");
    const ledgerCreateSpy = jest.spyOn(ArtistLedger, "create");
    const txnCreateSpy = jest.spyOn(Transaction, "create");

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(false);
    expect(result.reason).toBe("INSUFFICIENT_WALLET_BALANCE");
    expect(result.availableBalance).toBe(50);
    expect(result.requiredAmount).toBe(199);

    // CRITICAL: Zero wallet deduction & zero artist earnings
    expect(debitSpy).not.toHaveBeenCalled();
    expect(ledgerCreateSpy).not.toHaveBeenCalled();
    expect(txnCreateSpy).not.toHaveBeenCalled();

    // Validity must remain unextended
    expect(mockSub.validUntil).toEqual(originalValidUntil);
    // Failure attempt count incremented
    expect(mockSub.failedRenewalAttempts).toBe(1);
    expect(mockSub.save).toHaveBeenCalled();
  });

  test("3. Subscription transitions to expired after reaching max failed renewal attempts past validity", async () => {
    const pastValidUntil = new Date(Date.now() - 24 * 3600 * 1000); // 1 day expired

    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      validUntil: pastValidUntil,
      failedRenewalAttempts: 2, // 3rd attempt will reach max
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    jest.spyOn(Transaction, "findOne").mockResolvedValue(null);
    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 10,
      currency: "INR",
    });

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(false);
    expect(result.failedAttempts).toBe(3);
    expect(result.status).toBe("expired");
    expect(mockSub.status).toBe("expired");
  });

  test("4. Idempotency guard: does not double-renew if current renewal cycle was already processed", async () => {
    const validUntil = new Date("2026-11-20T00:00:00.000Z");

    const mockSub = {
      _id: mockSubscriptionId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isRecurring: true,
      paymentSource: "wallet",
      validUntil,
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockSub);
    // Simulate transaction already exists for this renewal cycle
    jest.spyOn(Transaction, "findOne").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "paid",
    });

    const debitSpy = jest.spyOn(walletService, "debitWallet");

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(true);
    expect(result.alreadyProcessed).toBe(true);
    expect(debitSpy).not.toHaveBeenCalled();
  });

  test("5. Skips cancelled or non-recurring subscriptions", async () => {
    const mockCancelledSub = {
      _id: mockSubscriptionId,
      status: "cancelled",
      isRecurring: false,
      paymentSource: "wallet",
    };

    jest.spyOn(Subscription, "findById").mockResolvedValue(mockCancelledSub);

    const result = await walletRenewalService.renewSingleSubscription(mockSubscriptionId);

    expect(result.success).toBe(false);
    expect(result.reason).toBe("SUBSCRIPTION_NOT_RENEWABLE");
  });

  test("6. processAllDueRenewals sweeps all due subscriptions and aggregates results", async () => {
    const mockSubs = [
      { _id: "sub_1", paymentSource: "wallet" },
      { _id: "sub_2", paymentSource: "wallet" },
    ];

    jest.spyOn(Subscription, "find").mockResolvedValue(mockSubs);
    jest.spyOn(walletRenewalService, "renewSingleSubscription")
      .mockResolvedValueOnce({ success: true, renewed: true })
      .mockResolvedValueOnce({ success: false, reason: "INSUFFICIENT_WALLET_BALANCE" });

    const sweepResults = await walletRenewalService.processAllDueRenewals(60);

    expect(sweepResults.totalDue).toBe(2);
    expect(sweepResults.renewed).toBe(1);
    expect(sweepResults.failed).toBe(1);
    expect(sweepResults.details.length).toBe(2);
  });
});
