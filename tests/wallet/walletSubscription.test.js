import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { walletSubscriptionService } from "../../modules/wallet/services/walletSubscription.service.js";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { Subscription } from "../../models/Subscription.js";
import { Transaction } from "../../models/Transaction.js";
import { Artist } from "../../models/Artist.js";
import { Counter } from "../../models/Counter.js";
import { ArtistLedger } from "../../modules/artist-payout/models/ArtistLedger.js";
import { ArtistBalance } from "../../modules/artist-payout/models/ArtistBalance.js";

describe("Wallet Subscriptions (Phase 4) - Subscription Activation & Debits", () => {
  const mockUserId = new mongoose.Types.ObjectId().toString();
  const mockArtistId = new mongoose.Types.ObjectId().toString();
  const mockWalletId = new mongoose.Types.ObjectId().toString();

  const mockArtist = {
    _id: mockArtistId,
    name: "Test Artist",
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
    process.env.DEFAULT_TRIAL_PERIOD_DAYS = "1";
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

  test("1. First-time subscriber receives free trial without wallet debit", async () => {
    // No active subscription, no prior trial
    jest.spyOn(Subscription, "findOne")
      .mockResolvedValueOnce(null) // existingActiveSub
      .mockResolvedValueOnce(null); // existingTrial

    jest.spyOn(Subscription, "findOneAndUpdate").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "trialing",
    });
    jest.spyOn(Transaction, "create").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    const debitSpy = jest.spyOn(walletService, "debitWallet");

    const result = await walletSubscriptionService.subscribeWithWallet({
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      currency: "INR",
    });

    expect(result.success).toBe(true);
    expect(result.isTrial).toBe(true);
    expect(result.subscriptionId).toMatch(/^sub_wlt_/);
    expect(debitSpy).not.toHaveBeenCalled();
    expect(Subscription.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ userId: mockUserId, artistId: mockArtistId }),
      expect.objectContaining({
        status: "trialing",
        isTrial: true,
        gateway: "wallet",
        paymentSource: "wallet",
      }),
      expect.anything()
    );
  });

  test("2. Paid wallet subscription succeeds when wallet has sufficient balance", async () => {
    // Existing trial consumed
    jest.spyOn(Subscription, "findOne")
      .mockResolvedValueOnce(null) // existingActiveSub
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId(), isTrialUsed: true }); // existingTrial

    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 500, // sufficient for 199
      currency: "INR",
    });

    const mockDebitResult = {
      success: true,
      wallet: { _id: mockWalletId, balance: 301 },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 199 },
    };
    jest.spyOn(walletService, "debitWallet").mockResolvedValue(mockDebitResult);
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 100 });
    jest.spyOn(Transaction, "create").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "paid",
    });

    const ledgerCreateSpy = jest.spyOn(ArtistLedger, "create").mockResolvedValue([]);
    const balanceUpdateSpy = jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});
    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    jest.spyOn(Subscription, "findOneAndUpdate").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "active",
    });

    const result = await walletSubscriptionService.subscribeWithWallet({
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      currency: "INR",
    });

    expect(result.success).toBe(true);
    expect(result.isTrial).toBe(false);
    expect(result.remainingBalance).toBe(301);
    expect(result.subscriptionId).toMatch(/^sub_wlt_/);

    // Verify atomic debit was called
    expect(walletService.debitWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: mockUserId,
        amount: 199,
        currency: "INR",
        purpose: "artist_subscription",
      })
    );

    // Verify artist ledger and balance were updated
    expect(ledgerCreateSpy).toHaveBeenCalled();
    expect(balanceUpdateSpy).toHaveBeenCalled();

    // Verify Subscription document upserted with active status
    expect(Subscription.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ userId: mockUserId, artistId: mockArtistId }),
      expect.objectContaining({
        status: "active",
        isRecurring: true,
        gateway: "wallet",
        paymentSource: "wallet",
      }),
      expect.anything()
    );
  });

  test("3. Paid wallet subscription rejected when balance is insufficient (No partial debit)", async () => {
    // Existing trial consumed
    jest.spyOn(Subscription, "findOne")
      .mockResolvedValueOnce(null) // existingActiveSub
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId(), isTrialUsed: true }); // existingTrial

    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 100, // less than 199
      currency: "INR",
    });

    const debitSpy = jest.spyOn(walletService, "debitWallet");
    const subUpsertSpy = jest.spyOn(Subscription, "findOneAndUpdate");
    const ledgerCreateSpy = jest.spyOn(ArtistLedger, "create");

    const result = await walletSubscriptionService.subscribeWithWallet({
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      currency: "INR",
    });

    expect(result.success).toBe(false);
    expect(result.reason).toBe("INSUFFICIENT_WALLET_BALANCE");
    expect(result.availableBalance).toBe(100);
    expect(result.requiredAmount).toBe(199);

    // CRITICAL: debitWallet, artist ledger, and subscription upsert must NOT be called
    expect(debitSpy).not.toHaveBeenCalled();
    expect(ledgerCreateSpy).not.toHaveBeenCalled();
    expect(subUpsertSpy).not.toHaveBeenCalled();
  });

  test("4. Rejects subscription if user already has an active subscription for this artist", async () => {
    jest.spyOn(Subscription, "findOne").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "active",
      validUntil: new Date(Date.now() + 1000000),
    });

    await expect(
      walletSubscriptionService.subscribeWithWallet({
        userId: mockUserId,
        artistId: mockArtistId,
        cycle: "1m",
      })
    ).rejects.toThrow("Subscription is already active or in trial for this artist");
  });

  test("5. Paid wallet subscription converts INR plan amount into USD when wallet currency is USD", async () => {
    jest.spyOn(Subscription, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId(), isTrialUsed: true });

    jest.spyOn(Artist, "findById").mockResolvedValue(mockArtist);
    jest.spyOn(walletService, "getWallet").mockResolvedValue({
      _id: mockWalletId,
      balance: 20,
      currency: "USD",
    });

    jest.spyOn(walletService, "debitWallet").mockResolvedValue({
      success: true,
      wallet: { _id: mockWalletId, balance: 17.89, currency: "USD" },
      ledger: { _id: new mongoose.Types.ObjectId().toString(), amount: 2.11, currency: "USD" },
    });
    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 101 });
    jest.spyOn(Transaction, "create").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "paid",
    });
    jest.spyOn(ArtistLedger, "create").mockResolvedValue([]);
    jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});
    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(Subscription, "findOneAndUpdate").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "active",
    });

    const result = await walletSubscriptionService.subscribeWithWallet({
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      currency: "INR",
    });

    expect(result.success).toBe(true);
    expect(walletService.debitWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 2.11,
        currency: "USD",
      })
    );
  });
});
