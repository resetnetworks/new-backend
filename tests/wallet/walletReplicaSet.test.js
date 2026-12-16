import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { walletService } from "../../modules/wallet/services/wallet.service.js";
import { walletRepository } from "../../modules/wallet/repositories/wallet.repository.js";
import { Wallet } from "../../modules/wallet/models/Wallet.js";
import { WalletLedger } from "../../modules/wallet/models/WalletLedger.js";
import {
  getWalletBalance,
  getWalletTransactions,
} from "../../modules/wallet/controllers/wallet.controller.js";
import { parseMonetaryAmount } from "../../modules/wallet/domain/money.js";

describe("Wallet System - Real MongoDB Replica-Set Concurrency & Integrity Integration Tests", () => {
  let replSet;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
      replSet: {
        count: 1,
        storageEngine: "wiredTiger",
      },
    });
    await mongoose.connect(replSet.getUri(), {
      dbName: "wallet_replset_test",
    });

    // Ensure all unique & compound indexes exist in MongoDB before concurrency runs
    await Wallet.syncIndexes();
    await WalletLedger.syncIndexes();
  }, 60000);

  afterAll(async () => {
    await mongoose.disconnect();
    if (replSet) {
      await replSet.stop();
    }
  }, 30000);

  beforeEach(async () => {
    jest.restoreAllMocks();
    await Wallet.collection.deleteMany({});
    await WalletLedger.collection.deleteMany({});
  });

  /**
   * Assertion helper verifying wallet.balance matches exact algebraic sum of ledger entries.
   */
  async function assertWalletMatchesLedger(userId) {
    const wallet = await Wallet.findOne({ userId }).lean();
    const entries = await WalletLedger.find({ userId }).sort({ createdAt: 1, _id: 1 }).lean();

    let expectedMinor = 0;
    for (const entry of entries) {
      if (entry.type === "credit") {
        expectedMinor += entry.amountMinor;
      } else if (entry.type === "debit") {
        expectedMinor -= entry.amountMinor;
      }
      expect(expectedMinor).toBeGreaterThanOrEqual(0);
    }

    expect(wallet.balanceMinor).toBe(expectedMinor);
    expect(wallet.balance).toBe(expectedMinor / 100);
    expect(entries.length).toBe(wallet.version);
    return { wallet, entries, expectedMinor };
  }

  test("0. Database indexes exist for Wallet and WalletLedger", async () => {
    const walletIndexes = await Wallet.collection.indexes();
    const ledgerIndexes = await WalletLedger.collection.indexes();

    expect(walletIndexes.some((idx) => idx.key.userId === 1 && idx.unique)).toBe(true);
    expect(
      walletIndexes.some((idx) => idx.key.userId === 1 && idx.key.currency === 1 && idx.unique)
    ).toBe(true);
    expect(ledgerIndexes.some((idx) => idx.key.idempotencyKey === 1 && idx.unique)).toBe(true);
  });

  test("1. Normal wallet creation", async () => {
    const userId = new mongoose.Types.ObjectId();
    const wallet = await walletService.getWallet(userId);

    expect(wallet).toBeDefined();
    expect(String(wallet.userId)).toBe(String(userId));
    expect(wallet.balance).toBe(0);
    expect(wallet.balanceMinor).toBe(0);
    expect(wallet.currency).toBe("INR");
    expect(wallet.status).toBe("active");
  });

  test("2. Simultaneous wallet creation for the same user creates strictly one wallet", async () => {
    const userId = new mongoose.Types.ObjectId();

    const results = await Promise.all(
      Array.from({ length: 10 }, () => walletService.getWallet(userId))
    );

    const uniqueIds = new Set(results.map((w) => String(w._id)));
    expect(uniqueIds.size).toBe(1);

    const dbCount = await Wallet.countDocuments({ userId });
    expect(dbCount).toBe(1);
  });

  test("3. Successful wallet credit updates balance and writes consistent ledger entry", async () => {
    const userId = new mongoose.Types.ObjectId();

    const res = await walletService.creditWallet({
      userId,
      amount: 250.75,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_credit_1",
      idempotencyKey: "idem_rs_credit_1",
      description: "Initial deposit",
    });

    expect(res.success).toBe(true);
    expect(res.alreadyProcessed).toBe(false);
    expect(res.wallet.balance).toBe(250.75);
    expect(res.wallet.balanceMinor).toBe(25075);
    expect(res.ledger.balanceBefore).toBe(0);
    expect(res.ledger.balanceAfter).toBe(250.75);
    expect(res.ledger.amountMinor).toBe(25075);

    await assertWalletMatchesLedger(userId);
  });

  test("4. Successful wallet debit updates balance and writes consistent ledger entry", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 500,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_seed_4",
      idempotencyKey: "idem_rs_seed_4",
    });

    const debitRes = await walletService.debitWallet({
      userId,
      amount: 199.25,
      currency: "INR",
      purpose: "artist_subscription",
      referenceId: "sub_4",
      idempotencyKey: "idem_rs_debit_4",
    });

    expect(debitRes.success).toBe(true);
    expect(debitRes.wallet.balance).toBe(300.75);
    expect(debitRes.ledger.balanceBefore).toBe(500);
    expect(debitRes.ledger.balanceAfter).toBe(300.75);

    await assertWalletMatchesLedger(userId);
  });

  test("5. Insufficient balance prevents partial debit and writes zero ledger entries", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 100,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_seed_5",
      idempotencyKey: "idem_rs_seed_5",
    });

    const debitRes = await walletService.debitWallet({
      userId,
      amount: 199,
      currency: "INR",
      purpose: "artist_subscription",
      referenceId: "sub_5",
      idempotencyKey: "idem_rs_debit_5",
    });

    expect(debitRes.success).toBe(false);
    expect(debitRes.reason).toBe("INSUFFICIENT_FUNDS");
    expect(debitRes.available).toBe(100);
    expect(debitRes.required).toBe(199);

    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(100);
    expect(entries.length).toBe(1);
  });

  test("6. Multiple concurrent debits never overdraft or allow partial debit", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 500,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_seed_6",
      idempotencyKey: "idem_rs_seed_6",
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        walletService.debitWallet({
          userId,
          amount: 100,
          currency: "INR",
          purpose: "artist_subscription",
          referenceId: `sub_conc_${idx}`,
          idempotencyKey: `idem_rs_conc_debit_${idx}`,
        })
      )
    );

    const succeeded = results.filter((r) => r.success);
    const failed = results.filter((r) => !r.success);

    expect(succeeded.length).toBe(5);
    expect(failed.length).toBe(5);
    failed.forEach((f) => expect(f.reason).toBe("INSUFFICIENT_FUNDS"));

    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(0);
    expect(entries.filter((e) => e.type === "debit").length).toBe(5);
  });

  test("7. Multiple concurrent credits serialize accurately without floating-point drift", async () => {
    const userId = new mongoose.Types.ObjectId();

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        walletService.creditWallet({
          userId,
          amount: idx % 2 === 0 ? 25.15 : 0.2,
          currency: "INR",
          purpose: "wallet_funding",
          referenceId: `txn_conc_cred_${idx}`,
          idempotencyKey: `idem_rs_conc_cred_${idx}`,
        })
      )
    );

    expect(results.every((r) => r.success && !r.alreadyProcessed)).toBe(true);

    const expectedMinor = Array.from({ length: 10 }, (_, idx) =>
      idx % 2 === 0 ? 2515 : 20
    ).reduce((a, b) => a + b, 0);

    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balanceMinor).toBe(expectedMinor);
    expect(entries.length).toBe(10);
  });

  test("8. Duplicate credit requests (sequential & concurrent) with same idempotency key credit strictly once", async () => {
    const userId = new mongoose.Types.ObjectId();
    const payload = {
      userId,
      amount: 350,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_idem_credit",
      idempotencyKey: "idem_rs_dup_credit_key",
    };

    const concurrent = await Promise.all([
      walletService.creditWallet(payload),
      walletService.creditWallet(payload),
      walletService.creditWallet(payload),
    ]);

    const retry = await walletService.creditWallet(payload);

    expect(concurrent.every((r) => r.success)).toBe(true);
    expect(concurrent.filter((r) => !r.alreadyProcessed).length).toBe(1);
    expect(concurrent.filter((r) => r.alreadyProcessed).length).toBe(2);
    expect(retry.alreadyProcessed).toBe(true);

    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(350);
    expect(entries.length).toBe(1);
  });

  test("9. Duplicate debit requests (sequential & concurrent) with same idempotency key debit strictly once", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 500,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_seed_9",
      idempotencyKey: "idem_rs_seed_9",
    });

    const debitPayload = {
      userId,
      amount: 150,
      currency: "INR",
      purpose: "subscription_renewal",
      referenceId: "sub_idem_9",
      idempotencyKey: "idem_rs_dup_debit_key",
    };

    const concurrent = await Promise.all([
      walletService.debitWallet(debitPayload),
      walletService.debitWallet(debitPayload),
      walletService.debitWallet(debitPayload),
    ]);
    const retry = await walletService.debitWallet(debitPayload);

    expect(concurrent.every((r) => r.success)).toBe(true);
    expect(concurrent.filter((r) => !r.alreadyProcessed).length).toBe(1);
    expect(retry.alreadyProcessed).toBe(true);

    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(350);
    expect(entries.length).toBe(2);
  });

  test("10. Same idempotency key with different amounts is rejected (409 Conflict)", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 200,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_10",
      idempotencyKey: "idem_rs_diff_amount",
    });

    await expect(
      walletService.creditWallet({
        userId,
        amount: 500,
        currency: "INR",
        purpose: "wallet_funding",
        referenceId: "txn_10",
        idempotencyKey: "idem_rs_diff_amount",
      })
    ).rejects.toMatchObject({
      statusCode: 409,
    });

    const { wallet } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(200);
  });

  test("11. Same idempotency key with different users is rejected without leaking other user's data", async () => {
    const userA = new mongoose.Types.ObjectId();
    const userB = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId: userA,
      amount: 200,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_11",
      idempotencyKey: "idem_rs_cross_user",
    });

    await expect(
      walletService.creditWallet({
        userId: userB,
        amount: 200,
        currency: "INR",
        purpose: "wallet_funding",
        referenceId: "txn_11",
        idempotencyKey: "idem_rs_cross_user",
      })
    ).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(await Wallet.findOne({ userId: userB })).toBeNull();
  });

  test("12. Same idempotency key with different transaction types/purposes/references is rejected", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 200,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "ref_12",
      idempotencyKey: "idem_rs_type_conflict",
    });

    await expect(
      walletService.debitWallet({
        userId,
        amount: 200,
        currency: "INR",
        purpose: "wallet_funding",
        referenceId: "ref_12",
        idempotencyKey: "idem_rs_type_conflict",
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(
      walletService.creditWallet({
        userId,
        amount: 200,
        currency: "INR",
        purpose: "refund",
        referenceId: "ref_12",
        idempotencyKey: "idem_rs_type_conflict",
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(
      walletService.creditWallet({
        userId,
        amount: 200,
        currency: "INR",
        purpose: "wallet_funding",
        referenceId: "ref_other",
        idempotencyKey: "idem_rs_type_conflict",
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("13. Currency mismatch prevents INR wallet from being credited or debited as USD", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 500,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_13_seed",
      idempotencyKey: "idem_rs_13_seed",
    });

    await expect(
      walletService.creditWallet({
        userId,
        amount: 10,
        currency: "USD",
        purpose: "wallet_funding",
        referenceId: "txn_13_usd_c",
        idempotencyKey: "idem_rs_13_usd_c",
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      walletService.debitWallet({
        userId,
        amount: 10,
        currency: "USD",
        purpose: "artist_subscription",
        referenceId: "txn_13_usd_d",
        idempotencyKey: "idem_rs_13_usd_d",
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(500);
    expect(wallet.currency).toBe("INR");
    expect(entries.length).toBe(1);
  });

  test("14. Invalid monetary values (NaN, Infinity, negative, zero, booleans, >2 decimals, over limit) and invalid currency/pagination are rejected", async () => {
    const userId = new mongoose.Types.ObjectId();
    const badAmounts = [NaN, Infinity, -Infinity, 0, -50, true, false, null, undefined, "abc", 10.123, 50000000];

    for (let i = 0; i < badAmounts.length; i++) {
      await expect(
        walletService.creditWallet({
          userId,
          amount: badAmounts[i],
          currency: "INR",
          purpose: "wallet_funding",
          referenceId: `ref_bad_${i}`,
          idempotencyKey: `idem_bad_${i}`,
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    }

    await expect(
      walletService.creditWallet({
        userId,
        amount: 100,
        currency: "BTC",
        purpose: "wallet_funding",
        referenceId: "ref_bad_curr",
        idempotencyKey: "idem_bad_curr",
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Strict pagination validation
    await expect(walletService.getTransactionHistory(userId, { page: 0, limit: 10 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(walletService.getTransactionHistory(userId, { page: -1, limit: 10 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(walletService.getTransactionHistory(userId, { page: 1.5, limit: 10 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(walletService.getTransactionHistory(userId, { page: 1, limit: 101 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(walletService.getTransactionHistory(userId, { page: 1, limit: 0 })).rejects.toMatchObject({ statusCode: 400 });

    // Exact decimal math check
    expect(parseMonetaryAmount(0.3, "INR").minorUnits).toBe(30);
    expect(parseMonetaryAmount("199.99", "INR").minorUnits).toBe(19999);
  });

  test("15. Ledger creation failure rolls back Wallet balance atomically (no balance change without ledger)", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 300,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_15_seed",
      idempotencyKey: "idem_rs_15_seed",
    });

    // Inject failure right after atomicDebit / atomicCredit executes inside transaction
    const createSpy = jest.spyOn(WalletLedger, "create").mockRejectedValueOnce(new Error("Simulated ledger disk failure"));

    await expect(
      walletService.debitWallet({
        userId,
        amount: 100,
        currency: "INR",
        purpose: "artist_subscription",
        referenceId: "sub_15_fail",
        idempotencyKey: "idem_rs_15_fail",
      })
    ).rejects.toMatchObject({ statusCode: 500 });

    expect(createSpy).toHaveBeenCalledTimes(1);

    // Balance MUST still be 300 because MongoDB transaction rolled back atomicDebit!
    const { wallet, entries } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBe(300);
    expect(entries.length).toBe(1);
  });

  test("16. Database transaction failure does not return misleading INSUFFICIENT_FUNDS error", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 400,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_16_seed",
      idempotencyKey: "idem_rs_16_seed",
    });

    const dbErr = new Error("Simulated transient failure");
    dbErr.code = 112;
    dbErr.errorLabels = ["TransientTransactionError"];
    jest.spyOn(walletRepository, "atomicDebit").mockRejectedValue(dbErr);

    let thrownError = null;
    let returnedValue = null;
    try {
      returnedValue = await walletService.debitWallet({
        userId,
        amount: 100,
        currency: "INR",
        purpose: "artist_subscription",
        referenceId: "sub_16",
        idempotencyKey: "idem_rs_16_fail",
      });
    } catch (err) {
      thrownError = err;
    }

    expect(returnedValue).toBeNull();
    expect(thrownError).toBeDefined();
    expect(thrownError.statusCode).toBe(503);
    expect(thrownError.message).not.toMatch(/insufficient/i);
  });

  test("17. Concurrent mixed credit and debit operations preserve strict ledger and balance consistency", async () => {
    const userId = new mongoose.Types.ObjectId();

    await walletService.creditWallet({
      userId,
      amount: 300,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_17_seed",
      idempotencyKey: "idem_rs_17_seed",
    });

    const ops = [
      walletService.creditWallet({
        userId,
        amount: 50.25,
        currency: "INR",
        purpose: "wallet_funding",
        referenceId: "txn_17_c1",
        idempotencyKey: "idem_rs_17_c1",
      }),
      walletService.debitWallet({
        userId,
        amount: 199.5,
        currency: "INR",
        purpose: "artist_subscription",
        referenceId: "sub_17_d1",
        idempotencyKey: "idem_rs_17_d1",
      }),
      walletService.creditWallet({
        userId,
        amount: 100.75,
        currency: "INR",
        purpose: "refund",
        referenceId: "txn_17_c2",
        idempotencyKey: "idem_rs_17_c2",
      }),
      walletService.debitWallet({
        userId,
        amount: 200,
        currency: "INR",
        purpose: "artist_subscription",
        referenceId: "sub_17_d2",
        idempotencyKey: "idem_rs_17_d2",
      }),
      walletService.debitWallet({
        userId,
        amount: 150,
        currency: "INR",
        purpose: "subscription_renewal",
        referenceId: "sub_17_d3",
        idempotencyKey: "idem_rs_17_d3",
      }),
    ];

    const outcomes = await Promise.all(ops);
    expect(outcomes.every((r) => typeof r.success === "boolean")).toBe(true);

    const { wallet } = await assertWalletMatchesLedger(userId);
    expect(wallet.balance).toBeGreaterThanOrEqual(0);
  });

  test("18. Ledger entries are strictly immutable, histories are user-isolated, and controllers enforce auth", async () => {
    const userA = new mongoose.Types.ObjectId();
    const userB = new mongoose.Types.ObjectId();

    const creditRes = await walletService.creditWallet({
      userId: userA,
      amount: 250,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_18_a",
      idempotencyKey: "idem_rs_18_a",
    });

    await walletService.creditWallet({
      userId: userB,
      amount: 999,
      currency: "INR",
      purpose: "wallet_funding",
      referenceId: "txn_18_b",
      idempotencyKey: "idem_rs_18_b",
    });

    // Immutability checks on WalletLedger
    await expect(
      WalletLedger.updateOne({ _id: creditRes.ledger._id }, { $set: { amount: 9999 } })
    ).rejects.toThrow(/immutable/i);

    await expect(
      WalletLedger.findOneAndUpdate({ _id: creditRes.ledger._id }, { $set: { amount: 1 } })
    ).rejects.toThrow(/immutable/i);

    await expect(
      WalletLedger.deleteOne({ _id: creditRes.ledger._id })
    ).rejects.toThrow(/immutable/i);

    // User A history only contains User A's entries
    const historyA = await walletService.getTransactionHistory(userA, { page: 1, limit: 20 });
    expect(historyA.entries.length).toBe(1);
    expect(String(historyA.entries[0].userId)).toBe(String(userA));

    // Unauthenticated controller requests reject with 401 instead of 500 TypeError
    const unauthReq = { user: null, query: {} };
    const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await expect(getWalletBalance(unauthReq, mockRes)).rejects.toMatchObject({ statusCode: 401 });
    await expect(getWalletTransactions(unauthReq, mockRes)).rejects.toMatchObject({ statusCode: 401 });
  });
});
