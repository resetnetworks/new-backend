import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { walletRepository } from "../../modules/wallet/repositories/wallet.repository.js";
import { walletLedgerRepository } from "../../modules/wallet/repositories/walletLedger.repository.js";

describe("Wallet Foundation - Unit & Logic Integrity Tests", () => {
  const mockUserId = new mongoose.Types.ObjectId().toString();
  const mockWalletId = new mongoose.Types.ObjectId().toString();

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

  test("1. getWallet returns existing wallet or creates a new one", async () => {
    const mockWallet = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 0,
      currency: "USD",
      status: "active",
    };

    jest.spyOn(walletRepository, "getOrCreateWallet").mockResolvedValue(mockWallet);

    const wallet = await walletService.getWallet(mockUserId);
    expect(wallet).toBeDefined();
    expect(wallet.balance).toBe(0);
    expect(wallet.currency).toBe("USD");
    expect(walletRepository.getOrCreateWallet).toHaveBeenCalledWith(mockUserId);
  });

  test("2. creditWallet increments balance and creates a corresponding ledger entry", async () => {
    const mockWalletBefore = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 100,
      status: "active",
    };
    const mockWalletAfter = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 600,
      status: "active",
    };
    const mockLedgerEntry = {
      _id: new mongoose.Types.ObjectId().toString(),
      walletId: mockWalletId,
      userId: mockUserId,
      type: "credit",
      amount: 500,
      currency: "INR",
      balanceBefore: 100,
      balanceAfter: 600,
      purpose: "wallet_funding",
      referenceId: "txn_topup_123",
      idempotencyKey: "idem_topup_123",
    };

    jest.spyOn(walletLedgerRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(walletRepository, "getOrCreateWallet").mockResolvedValue(mockWalletBefore);
    jest.spyOn(walletRepository, "atomicCredit").mockResolvedValue(mockWalletAfter);
    jest.spyOn(walletLedgerRepository, "createEntry").mockResolvedValue(mockLedgerEntry);

    const result = await walletService.creditWallet({
      userId: mockUserId,
      amount: 500,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_topup_123",
      idempotencyKey: "idem_topup_123",
    });

    expect(result.success).toBe(true);
    expect(result.alreadyProcessed).toBe(false);
    expect(result.wallet.balance).toBe(600);
    expect(result.ledger.type).toBe("credit");
    expect(result.ledger.amount).toBe(500);
    expect(result.ledger.balanceBefore).toBe(100);
    expect(result.ledger.balanceAfter).toBe(600);
    expect(walletRepository.atomicCredit).toHaveBeenCalledWith(mockWalletId, 500, expect.anything());
    expect(walletLedgerRepository.createEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "credit",
        amount: 500,
        balanceBefore: 100,
        balanceAfter: 600,
        idempotencyKey: "idem_topup_123",
      }),
      expect.anything()
    );
  });

  test("3. creditWallet with identical idempotencyKey returns alreadyProcessed without double-crediting", async () => {
    const existingLedger = {
      _id: new mongoose.Types.ObjectId().toString(),
      walletId: mockWalletId,
      userId: mockUserId,
      type: "credit",
      amount: 500,
      idempotencyKey: "idem_topup_duplicate",
    };
    const mockWallet = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 500,
      status: "active",
    };

    jest.spyOn(walletLedgerRepository, "findByIdempotencyKey").mockResolvedValue(existingLedger);
    jest.spyOn(walletRepository, "findByUserId").mockResolvedValue(mockWallet);
    const atomicCreditSpy = jest.spyOn(walletRepository, "atomicCredit");

    const result = await walletService.creditWallet({
      userId: mockUserId,
      amount: 500,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_topup_dup",
      idempotencyKey: "idem_topup_duplicate",
    });

    expect(result.success).toBe(true);
    expect(result.alreadyProcessed).toBe(true);
    expect(result.ledger).toEqual(existingLedger);
    expect(atomicCreditSpy).not.toHaveBeenCalled();
  });

  test("4. debitWallet succeeds when balance is sufficient", async () => {
    const mockWalletBefore = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 500,
      status: "active",
    };
    const mockWalletAfter = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 301,
      status: "active",
    };
    const mockLedgerEntry = {
      _id: new mongoose.Types.ObjectId().toString(),
      walletId: mockWalletId,
      userId: mockUserId,
      type: "debit",
      amount: 199,
      balanceBefore: 500,
      balanceAfter: 301,
      purpose: "artist_subscription",
      referenceId: "sub_123",
      idempotencyKey: "idem_debit_123",
    };

    jest.spyOn(walletLedgerRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(walletRepository, "findByUserId").mockResolvedValue(mockWalletBefore);
    jest.spyOn(walletRepository, "atomicDebit").mockResolvedValue(mockWalletAfter);
    jest.spyOn(walletLedgerRepository, "createEntry").mockResolvedValue(mockLedgerEntry);

    const result = await walletService.debitWallet({
      userId: mockUserId,
      amount: 199,
      currency: "INR",
      purpose: "artist_subscription",
      referenceId: "sub_123",
      idempotencyKey: "idem_debit_123",
    });

    expect(result.success).toBe(true);
    expect(result.alreadyProcessed).toBe(false);
    expect(result.wallet.balance).toBe(301);
    expect(result.ledger.type).toBe("debit");
    expect(result.ledger.amount).toBe(199);
    expect(result.ledger.balanceBefore).toBe(500);
    expect(result.ledger.balanceAfter).toBe(301);
  });

  test("5. debitWallet rejects with INSUFFICIENT_FUNDS when balance < required amount (Zero partial debit)", async () => {
    const mockWalletLowBalance = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 100, // less than 199
      status: "active",
    };

    jest.spyOn(walletLedgerRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(walletRepository, "findByUserId").mockResolvedValue(mockWalletLowBalance);
    const atomicDebitSpy = jest.spyOn(walletRepository, "atomicDebit");
    const createEntrySpy = jest.spyOn(walletLedgerRepository, "createEntry");

    const result = await walletService.debitWallet({
      userId: mockUserId,
      amount: 199,
      currency: "INR",
      purpose: "artist_subscription",
      referenceId: "sub_low_bal",
      idempotencyKey: "idem_debit_fail",
    });

    expect(result.success).toBe(false);
    expect(result.reason).toBe("INSUFFICIENT_FUNDS");
    expect(result.available).toBe(100);
    expect(result.required).toBe(199);

    // CRITICAL GUARANTEE: Never call atomicDebit or createEntry when insufficient!
    expect(atomicDebitSpy).not.toHaveBeenCalled();
    expect(createEntrySpy).not.toHaveBeenCalled();
  });

  test("6. debitWallet rejects when wallet is inactive or frozen", async () => {
    const mockFrozenWallet = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 1000,
      status: "frozen",
    };

    jest.spyOn(walletLedgerRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(walletRepository, "findByUserId").mockResolvedValue(mockFrozenWallet);

    const result = await walletService.debitWallet({
      userId: mockUserId,
      amount: 199,
      currency: "INR",
      purpose: "artist_subscription",
      referenceId: "sub_frozen",
      idempotencyKey: "idem_debit_frozen",
    });

    expect(result.success).toBe(false);
    expect(result.reason).toBe("WALLET_INACTIVE");
  });

  test("7. debitWallet catches concurrent race condition when atomicDebit returns null", async () => {
    const mockWalletBefore = {
      _id: mockWalletId,
      userId: mockUserId,
      balance: 200,
      status: "active",
    };

    jest.spyOn(walletLedgerRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(walletRepository, "findByUserId").mockResolvedValue(mockWalletBefore);
    // Simulate concurrent thread spending the balance right before atomicDebit executes
    jest.spyOn(walletRepository, "atomicDebit").mockResolvedValue(null);

    const result = await walletService.debitWallet({
      userId: mockUserId,
      amount: 199,
      currency: "INR",
      purpose: "artist_subscription",
      referenceId: "sub_race",
      idempotencyKey: "idem_debit_race",
    });

    expect(result.success).toBe(false);
    expect(result.reason).toBe("INSUFFICIENT_FUNDS");
  });
});
