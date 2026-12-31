import { jest } from "@jest/globals";
import mongoose from "mongoose";
import crypto from "crypto";
import {
  razorpayWebhook,
  processRazorpaySubscriptionPayment,
} from "../../controllers/webhookController.js";
import { markTransactionPaid } from "../../services/paymentService.js";
import { Transaction } from "../../models/Transaction.js";
import { Subscription } from "../../models/Subscription.js";
import { User } from "../../models/User.js";
import { Artist } from "../../models/Artist.js";
import { Counter } from "../../models/Counter.js";
import { ArtistLedger } from "../../modules/artist-payout/models/ArtistLedger.js";
import { ArtistBalance } from "../../modules/artist-payout/models/ArtistBalance.js";
import { EmailService } from "../../modules/email-services/email.service.js";
import { eventDispatcher } from "../../modules/analytics/index.js";
import { razorpay } from "../../utils/razorpay.js";

describe("Razorpay Subscription Renewals (Gap 1.1 Fix)", () => {
  const mockUserId = new mongoose.Types.ObjectId();
  const mockArtistId = new mongoose.Types.ObjectId();
  const mockSubDocId = new mongoose.Types.ObjectId();
  const mockTxnId = new mongoose.Types.ObjectId();
  const mockRzpSubId = "sub_rzp_test_123";

  let mockSession;

  const createMockRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    res.send = jest.fn().mockReturnValue(res);
    return res;
  };

  const signPayload = (payloadObj, secret = "test_rzp_webhook_secret") => {
    const rawBody = Buffer.from(JSON.stringify(payloadObj));
    const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    return { rawBody, signature };
  };

  beforeEach(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = "test_rzp_webhook_secret";

    mockSession = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(true),
      abortTransaction: jest.fn().mockResolvedValue(true),
      endSession: jest.fn().mockResolvedValue(true),
      inTransaction: jest.fn().mockReturnValue(false),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValue(mockSession);

    jest.spyOn(Counter, "findOneAndUpdate").mockResolvedValue({ seq: 101 });
    jest.spyOn(User, "findById").mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: mockUserId, email: "listener@example.com" }),
    });
    jest.spyOn(User, "findByIdAndUpdate").mockResolvedValue({ _id: mockUserId });
    jest.spyOn(Artist, "findById").mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: mockArtistId, name: "Test Artist" }),
    });
    jest.spyOn(EmailService, "sendSubscriptionInvoice").mockResolvedValue(true);
    jest.spyOn(eventDispatcher, "publish").mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("1. Recurring Month 2 renewal creates a new Transaction, credits ArtistLedger & ArtistBalance, and extends validUntil", async () => {
    const existingValidUntil = new Date(Date.now() + 2 * 86400 * 1000);
    const mockSub = {
      _id: mockSubDocId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "active",
      isTrial: false,
      isRecurring: true,
      gateway: "razorpay",
      externalSubscriptionId: mockRzpSubId,
      validUntil: existingValidUntil,
    };

    const createdRenewalTxn = {
      _id: mockTxnId,
      userId: mockUserId,
      artistId: mockArtistId,
      itemId: mockArtistId,
      itemType: "artist-subscription",
      amount: 199,
      currency: "INR",
      gateway: "razorpay",
      paymentSource: "gateway",
      status: "pending",
      platformFee: 29.85,
      artistShare: 169.15,
      paymentId: "pay_month2_001",
      razorpayInvoiceId: "inv_month2_001",
      metadata: {
        razorpaySubscriptionId: mockRzpSubId,
        razorpayPaymentId: "pay_month2_001",
        razorpayInvoiceId: "inv_month2_001",
        cycle: "1m",
        isRenewal: true,
      },
      save: jest.fn().mockResolvedValue(true),
    };

    // Idempotency lookup -> null, Pending initial txn lookup -> null
    jest
      .spyOn(Transaction, "findOne")
      .mockResolvedValueOnce(null) // existingByPayment
      .mockResolvedValueOnce(null) // pendingInitialTxn
      .mockReturnValueOnce({
        // markTransactionPaid query
        session: jest.fn().mockResolvedValue(createdRenewalTxn),
      });

    jest
      .spyOn(Subscription, "findOne")
      .mockResolvedValueOnce(mockSub) // handleRazorpaySubscriptionRenewal
      .mockResolvedValueOnce(mockSub); // updateUserAfterPurchase

    const txnCreateSpy = jest
      .spyOn(Transaction, "create")
      .mockResolvedValue(createdRenewalTxn);

    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });
    const ledgerCreateSpy = jest
      .spyOn(ArtistLedger, "create")
      .mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);
    const balanceUpdateSpy = jest
      .spyOn(ArtistBalance, "findOneAndUpdate")
      .mockResolvedValue({ artistId: mockArtistId, totalEarned: 1.79 });
    const subUpdateSpy = jest
      .spyOn(Subscription, "findOneAndUpdate")
      .mockResolvedValue({ ...mockSub, validUntil: new Date(existingValidUntil.getTime() + 30 * 86400 * 1000) });

    const result = await processRazorpaySubscriptionPayment({
      subscriptionId: mockRzpSubId,
      paymentId: "pay_month2_001",
      razorpayOrderId: "order_month2_001",
      invoiceId: "inv_month2_001",
      amountPaidInPaise: 19900,
      currency: "INR",
    });

    expect(result.isRenewal).toBe(true);
    expect(result.alreadyProcessed).toBe(false);
    expect(result.transaction.status).toBe("paid");

    // Verify renewal transaction was created with accurate fee split & metadata
    expect(txnCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: mockUserId,
        artistId: mockArtistId,
        amount: 199,
        platformFee: 29.85,
        artistShare: 169.15,
        gateway: "razorpay",
        paymentId: "pay_month2_001",
        razorpayInvoiceId: "inv_month2_001",
        metadata: expect.objectContaining({
          razorpaySubscriptionId: mockRzpSubId,
          isRenewal: true,
          cycle: "1m",
        }),
      })
    );

    // Verify artist earnings ledger & balance were credited
    expect(ledgerCreateSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          artistId: mockArtistId,
          type: "credit",
          source: "subscription",
          refId: mockTxnId,
          amount: 169.15,
          currency: "INR",
        }),
      ],
      expect.objectContaining({ session: mockSession })
    );
    expect(balanceUpdateSpy).toHaveBeenCalledTimes(1);

    // Verify subscription validity extended from existingValidUntil (+30d)
    const updateCallArgs = subUpdateSpy.mock.calls[0][1];
    const diffDays = Math.round(
      (updateCallArgs.validUntil.getTime() - existingValidUntil.getTime()) / 86400000
    );
    expect(diffDays).toBe(30);
    expect(updateCallArgs.status).toBe("active");
    expect(updateCallArgs.transactionId).toBe(mockTxnId);

    // Verify invoice email and analytics event fired
    expect(EmailService.sendSubscriptionInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: mockUserId,
        transactionId: mockTxnId,
      })
    );
    expect(eventDispatcher.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "subscription_renewed",
        userId: mockUserId,
        artistId: mockArtistId,
      })
    );
  });

  test("2. Duplicate webhook delivery (e.g. subscription.charged after payment.captured) is idempotent and does NOT double-credit", async () => {
    const alreadyPaidTxn = {
      _id: mockTxnId,
      userId: mockUserId,
      artistId: mockArtistId,
      status: "paid",
      paymentId: "pay_month2_001",
      razorpayInvoiceId: "inv_month2_001",
      metadata: { isRenewal: true },
    };

    jest.spyOn(Transaction, "findOne").mockResolvedValueOnce(alreadyPaidTxn);
    const txnCreateSpy = jest.spyOn(Transaction, "create");
    const ledgerCreateSpy = jest.spyOn(ArtistLedger, "create");
    const subUpdateSpy = jest
      .spyOn(Subscription, "findOneAndUpdate")
      .mockResolvedValue({ externalSubscriptionId: mockRzpSubId, status: "active" });

    // Simulate subscription.charged webhook arriving after payment.captured already processed it
    jest.spyOn(razorpay.subscriptions, "fetch").mockResolvedValue({
      id: mockRzpSubId,
      status: "active",
    });

    const payload = {
      event: "subscription.charged",
      payload: {
        subscription: { entity: { id: mockRzpSubId, status: "active" } },
        payment: {
          entity: {
            id: "pay_month2_001",
            order_id: "order_month2_001",
            invoice_id: "inv_month2_001",
            amount: 19900,
            currency: "INR",
          },
        },
      },
    };
    const { rawBody, signature } = signPayload(payload);
    const req = { headers: { "x-razorpay-signature": signature }, body: rawBody };
    const res = createMockRes();

    await razorpayWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(txnCreateSpy).not.toHaveBeenCalled();
    expect(ledgerCreateSpy).not.toHaveBeenCalled();
    // Only the status="active" sync runs from subscriptionEvents switch, not validUntil extension
    expect(subUpdateSpy).toHaveBeenCalledWith(
      { externalSubscriptionId: mockRzpSubId },
      { status: "active" }
    );
  });

  test("3. Initial non-trial subscription payment settles pending Transaction instead of creating a duplicate renewal", async () => {
    const initialPendingTxn = {
      _id: mockTxnId,
      userId: mockUserId,
      artistId: mockArtistId,
      itemId: mockArtistId,
      itemType: "artist-subscription",
      amount: 199,
      currency: "INR",
      gateway: "razorpay",
      status: "pending",
      platformFee: 30,
      artistShare: 169,
      metadata: {
        razorpaySubscriptionId: mockRzpSubId,
        cycle: "1m",
      },
      save: jest.fn().mockResolvedValue(true),
    };

    jest
      .spyOn(Transaction, "findOne")
      .mockResolvedValueOnce(null) // existingByPayment
      .mockResolvedValueOnce(initialPendingTxn) // pendingInitialTxn
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue(initialPendingTxn),
      });

    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(ArtistLedger, "create").mockResolvedValue([{}]);
    jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});
    jest.spyOn(Subscription, "findOne").mockResolvedValue(null);
    jest.spyOn(Subscription, "findOneAndUpdate").mockResolvedValue({ status: "active" });

    const txnCreateSpy = jest.spyOn(Transaction, "create");

    jest.spyOn(razorpay.payments, "fetch").mockResolvedValue({
      id: "pay_init_001",
      invoice_id: "inv_init_001",
      amount: 19900,
      currency: "INR",
    });
    jest.spyOn(razorpay.invoices, "fetch").mockResolvedValue({
      id: "inv_init_001",
      subscription_id: mockRzpSubId,
    });

    const payload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_init_001",
            order_id: "order_init_001",
            amount: 19900,
            currency: "INR",
          },
        },
      },
    };
    const { rawBody, signature } = signPayload(payload);
    const req = { headers: { "x-razorpay-signature": signature }, body: rawBody };
    const res = createMockRes();

    await razorpayWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(txnCreateSpy).not.toHaveBeenCalled();
    expect(initialPendingTxn.status).toBe("paid");
    expect(initialPendingTxn.paymentId).toBe("pay_init_001");
    expect(initialPendingTxn.razorpayInvoiceId).toBe("inv_init_001");
    expect(eventDispatcher.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "subscription_started",
        properties: expect.objectContaining({
          externalSubscriptionId: mockRzpSubId,
        }),
      })
    );
  });

  test("4. Regression check: One-time Razorpay checkout still resolves by razorpayOrderId without breaking", async () => {
    const oneTimePendingTxn = {
      _id: mockTxnId,
      userId: mockUserId,
      artistId: mockArtistId,
      itemId: new mongoose.Types.ObjectId(),
      itemType: "song",
      amount: 49,
      currency: "INR",
      gateway: "razorpay",
      status: "pending",
      platformFee: 7.35,
      artistShare: 41.65,
      razorpayOrderId: "order_song_001",
      save: jest.fn().mockResolvedValue(true),
    };

    const findOneSpy = jest.spyOn(Transaction, "findOne").mockReturnValueOnce({
      session: jest.fn().mockResolvedValue(oneTimePendingTxn),
    });
    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(ArtistLedger, "create").mockResolvedValue([{}]);
    jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});

    const paidTxn = await markTransactionPaid({
      gateway: "razorpay",
      paymentId: "pay_song_001",
      razorpayOrderId: "order_song_001",
    });

    expect(findOneSpy).toHaveBeenCalledWith({ razorpayOrderId: "order_song_001" });
    expect(paidTxn.status).toBe("paid");
    expect(paidTxn.paymentId).toBe("pay_song_001");
  });

  test("5. Trial conversion via subscription.charged creates paid transaction, credits artist, and transitions subscription to active", async () => {
    const trialEndsAt = new Date(Date.now() - 60 * 1000);
    const trialingSub = {
      _id: mockSubDocId,
      userId: mockUserId,
      artistId: mockArtistId,
      cycle: "1m",
      status: "trialing",
      isTrial: true,
      isTrialUsed: true,
      isRecurring: true,
      gateway: "razorpay",
      externalSubscriptionId: mockRzpSubId,
      validUntil: trialEndsAt,
    };

    const conversionTxn = {
      _id: mockTxnId,
      userId: mockUserId,
      artistId: mockArtistId,
      itemId: mockArtistId,
      itemType: "artist-subscription",
      amount: 199,
      currency: "INR",
      gateway: "razorpay",
      status: "pending",
      platformFee: 29.85,
      artistShare: 169.15,
      paymentId: "pay_trial_conv_001",
      razorpayInvoiceId: "inv_trial_conv_001",
      metadata: {
        razorpaySubscriptionId: mockRzpSubId,
        razorpayPaymentId: "pay_trial_conv_001",
        razorpayInvoiceId: "inv_trial_conv_001",
        cycle: "1m",
        isRenewal: true,
      },
      save: jest.fn().mockResolvedValue(true),
    };

    jest
      .spyOn(Transaction, "findOne")
      .mockResolvedValueOnce(null) // existingByPayment
      .mockResolvedValueOnce(null) // pendingInitialTxn
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue(conversionTxn),
      });

    jest
      .spyOn(Subscription, "findOne")
      .mockResolvedValueOnce(trialingSub)
      .mockResolvedValueOnce(trialingSub);

    jest.spyOn(Transaction, "create").mockResolvedValue(conversionTxn);
    jest.spyOn(ArtistLedger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });
    const ledgerCreateSpy = jest.spyOn(ArtistLedger, "create").mockResolvedValue([{}]);
    jest.spyOn(ArtistBalance, "findOneAndUpdate").mockResolvedValue({});
    const subUpdateSpy = jest
      .spyOn(Subscription, "findOneAndUpdate")
      .mockResolvedValue({ status: "active", isTrial: false });

    jest.spyOn(razorpay.subscriptions, "fetch").mockResolvedValue({
      id: mockRzpSubId,
      status: "active",
    });

    const payload = {
      event: "subscription.charged",
      payload: {
        subscription: { entity: { id: mockRzpSubId, status: "active" } },
        payment: {
          entity: {
            id: "pay_trial_conv_001",
            order_id: "order_trial_conv_001",
            invoice_id: "inv_trial_conv_001",
            amount: 19900,
            currency: "INR",
          },
        },
      },
    };
    const { rawBody, signature } = signPayload(payload);
    const req = { headers: { "x-razorpay-signature": signature }, body: rawBody };
    const res = createMockRes();

    await razorpayWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(conversionTxn.status).toBe("paid");
    expect(ledgerCreateSpy).toHaveBeenCalledTimes(1);
    expect(subUpdateSpy).toHaveBeenCalledWith(
      { userId: mockUserId, artistId: mockArtistId },
      expect.objectContaining({
        status: "active",
        isTrial: false,
        transactionId: mockTxnId,
      }),
      expect.anything()
    );
  });
});
