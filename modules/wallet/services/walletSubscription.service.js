import { randomUUID } from "crypto";
import { Subscription } from "../../../models/Subscription.js";
import { Transaction } from "../../../models/Transaction.js";
import { Artist } from "../../../models/Artist.js";
import { walletService } from "./wallet.service.js";
import { creditArtistEarnings } from "../../artist-payout/services/artistEarningService.js";
import { getNextInvoiceNumber } from "../../../utils/invoiceNumber.js";
import { EXCHANGE_RATES } from "../../../utils/priceInUSD.js";
import { BadRequestError, NotFoundError } from "../../../errors/index.js";
import {
  convertWalletCurrencyAmount,
  DEFAULT_WALLET_CURRENCY,
  normalizeCurrency,
} from "../domain/money.js";

const PLATFORM_FEE_PERCENT = 0.15;
const CYCLE_DAYS_MAP = {
  "1m": 30,
  "3m": 90,
  "6m": 180,
  "12m": 365,
};

/**
 * Dispatches non-blocking side-effects (email invoice, notifications, analytics)
 */
async function dispatchSubscriptionSideEffects({
  userId,
  artistId,
  transactionId,
  platformSubId,
  cycle,
  amount,
}) {
  try {
    const { getUserEmailById } = await import("../../../utils/userEmailLookup.service.js");
    const { EmailService } = await import("../../email-services/email.service.js");
    const {
      sendArtistSubscriptionSuccessNotification,
      sendNewArtistSubscriberNotification,
    } = await import("../../notification-service/notification.service.js");
    const { eventDispatcher, EVENT_TYPES } = await import("../../analytics/index.js");

    const userEmail = await getUserEmailById(userId);
    if (userEmail) {
      await EmailService.sendSubscriptionInvoice({
        userId,
        userEmail,
        transactionId,
      }).catch((err) => console.warn("Email queue dispatch skipped:", err.message));
    }

    await sendArtistSubscriptionSuccessNotification({
      userId,
      artistId,
      itemId: artistId,
      itemType: "artist-subscription",
    }).catch(() => {});

    await sendNewArtistSubscriberNotification({
      artistId,
      subscriberId: userId,
      itemId: artistId,
    }).catch(() => {});
  } catch (sideEffectErr) {
    console.warn("Non-fatal side-effect warning:", sideEffectErr.message);
  }
}

/**
 * Dispatches non-blocking subscription start & funnel analytics for trials and paid activations
 */
async function dispatchSubscriptionAnalytics({
  funnelId,
  userId,
  artistId,
  subscriptionId,
  transactionId,
  platformSubId,
  cycle,
  amount = 0,
  currency = "INR",
  validUntil,
  isTrial = false,
}) {
  try {
    const { eventDispatcher, EVENT_TYPES, analyticsService } = await import("../../analytics/index.js");

    await eventDispatcher.publish({
      eventName: EVENT_TYPES.SUBSCRIPTION_STARTED,
      userId,
      artistId,
      ...(funnelId ? { funnelId } : {}),
      properties: {
        transactionId: transactionId || subscriptionId,
        externalSubscriptionId: platformSubId,
        gateway: "wallet",
        cycle,
        amount,
        isTrial,
      },
    });

    if (funnelId) {
      await analyticsService.completePaymentFunnel({
        funnelId,
        gatewaySessionId: platformSubId,
        userId,
        artistId,
        planId: cycle,
        transactionId: transactionId || subscriptionId,
        amount,
        currency,
        gateway: "wallet",
        metadata: {
          externalSubscriptionId: platformSubId,
          cycle,
          isTrial,
        },
      });
    }

    await analyticsService.recordSubscriptionActivated({
      funnelId,
      subscriptionId: subscriptionId || transactionId || platformSubId,
      externalSubscriptionId: platformSubId,
      userId,
      artistId,
      cycle,
      validUntil,
    });
  } catch (analyticsErr) {
    console.warn("Non-fatal subscription analytics warning:", analyticsErr.message);
  }
}

export const walletSubscriptionService = {
  /**
   * Subscribes a user to an artist using their wallet balance.
   * Enforces zero-partial-debit, atomic balance updates, artist earnings, and subscription activation.
   */
  async subscribeWithWallet({
    userId,
    artistId,
    cycle = "1m",
    currency = DEFAULT_WALLET_CURRENCY,
    isTrialRequested = false,
    funnelId = null,
  }) {
    if (!userId) throw new BadRequestError("User ID is required");
    if (!artistId) throw new BadRequestError("Artist ID is required");

    const validCycles = Object.keys(CYCLE_DAYS_MAP);
    if (!validCycles.includes(cycle)) {
      throw new BadRequestError(`Invalid subscription cycle. Must be one of: ${validCycles.join(", ")}`);
    }

    // 1. Check if user already has an active or trialing subscription for this artist
    const existingActiveSub = await Subscription.findOne({
      userId,
      artistId,
      status: { $in: ["active", "trialing"] },
      validUntil: { $gt: new Date() },
    });

    if (existingActiveSub) {
      throw new BadRequestError("Subscription is already active or in trial for this artist");
    }

    // 2. Check trial eligibility
    const existingTrial = await Subscription.findOne({
      userId,
      artistId,
      isTrialUsed: true,
    });

    const trialDaysEnv = process.env.DEFAULT_TRIAL_PERIOD_DAYS;
    const parsedTrialDays =
      trialDaysEnv !== undefined && trialDaysEnv !== ""
        ? parseInt(trialDaysEnv, 10)
        : 14;
    const trialDays =
      Number.isFinite(parsedTrialDays) && parsedTrialDays >= 0
        ? parsedTrialDays
        : 14;

    // First time subscribing -> activate free trial only if trialDays > 0
    if (trialDays > 0 && !existingTrial && !isTrialRequested) {
      const trialEndsAt = new Date(Date.now() + trialDays * 86400 * 1000);
      const platformSubId = `sub_wlt_${randomUUID()}`;

      const trialSub = await Subscription.findOneAndUpdate(
        { userId, artistId },
        {
          userId,
          artistId,
          cycle,
          startedAt: new Date(),
          validUntil: trialEndsAt,
          status: "trialing",
          isTrial: true,
          trialStartedAt: new Date(),
          trialEndsAt,
          isTrialUsed: true,
          isRecurring: true,
          gateway: "wallet",
          paymentSource: "wallet",
          externalSubscriptionId: platformSubId,
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      // Create $0 audit transaction
      const trialTransaction = await Transaction.create({
        userId,
        artistId,
        itemId: artistId,
        itemType: "artist-subscription",
        amount: 0,
        platformFee: 0,
        artistShare: 0,
        currency: currency.toUpperCase(),
        status: "paid",
        isTrialPeriod: true,
        gateway: "wallet",
        paymentSource: "wallet",
        metadata: {
          cycle,
          externalSubscriptionId: platformSubId,
          isTrial: true,
        },
      });

      await dispatchSubscriptionAnalytics({
        funnelId,
        userId,
        artistId,
        subscriptionId: trialSub?._id,
        transactionId: trialTransaction?._id,
        platformSubId,
        cycle,
        amount: 0,
        currency: currency.toUpperCase(),
        validUntil: trialEndsAt,
        isTrial: true,
      });

      return {
        success: true,
        isTrial: true,
        message: "Free trial subscription activated. Renewal will debit wallet at end of trial.",
        subscriptionId: platformSubId,
        trialEndsAt,
        validUntil: trialEndsAt,
      };
    }

    if (existingTrial && isTrialRequested) {
      throw new BadRequestError("Free trial has already been claimed for this artist. Please choose a paid subscription.");
    }

    // 3. Paid Subscription: Resolve artist and plan pricing
    const artist = await Artist.findById(artistId);
    if (!artist) {
      throw new NotFoundError("Artist not found");
    }

    const plan = artist.subscriptionPlans?.find((p) => p.cycle === cycle);
    if (!plan) {
      throw new NotFoundError(`No subscription plan found for cycle ${cycle}`);
    }

    const selectedCurrency = currency.toUpperCase();
    let amount = plan.basePrice?.amount || 0;

    if (plan.basePrice?.currency?.toUpperCase() === selectedCurrency) {
      amount = plan.basePrice.amount;
    } else if (plan.convertedPrices?.length) {
      const converted = plan.convertedPrices.find(
        (p) => p.currency.toUpperCase() === selectedCurrency
      );
      if (converted) amount = converted.amount;
    }

    if (!amount || amount <= 0) {
      throw new BadRequestError(`Subscription pricing not configured for cycle ${cycle}`);
    }

    // 4. Pre-check wallet balance (Strict Rule: No partial debit; convert plan amount to wallet currency when needed)
    const wallet = await walletService.getWallet(userId);
    const walletCurrency = normalizeCurrency(
      wallet.currency || selectedCurrency,
      { defaultCurrency: DEFAULT_WALLET_CURRENCY }
    );
    const debitConversion = convertWalletCurrencyAmount({
      amount,
      fromCurrency: selectedCurrency,
      toCurrency: walletCurrency,
    });
    const debitAmount = debitConversion.amount;

    if (wallet.balance < debitAmount) {
      return {
        success: false,
        reason: "INSUFFICIENT_WALLET_BALANCE",
        message: `Insufficient wallet balance. Available: ${wallet.balance} ${walletCurrency}, Required: ${debitAmount} ${walletCurrency}`,
        availableBalance: wallet.balance,
        requiredAmount: debitAmount,
        currency: walletCurrency,
      };
    }

    // 5. Execute Atomic Wallet Debit
    const platformSubId = `sub_wlt_${randomUUID()}`;
    const debitIdempotencyKey = `sub_wlt_${userId}_${artistId}_${cycle}_${Date.now()}`;

    const debitResult = await walletService.debitWallet({
      userId,
      amount: debitAmount,
      currency: walletCurrency,
      purpose: "artist_subscription",
      referenceId: artistId.toString(),
      idempotencyKey: debitIdempotencyKey,
      description: `Subscription to ${artist.name || "Artist"} (${cycle})`,
      metadata: {
        artistId: artistId.toString(),
        cycle,
        externalSubscriptionId: platformSubId,
        planAmount: amount,
        planCurrency: selectedCurrency,
        fxRate: debitConversion.fxRate,
      },
    });

    if (!debitResult.success) {
      return {
        success: false,
        reason: debitResult.reason,
        message: debitResult.message,
        availableBalance: debitResult.available,
        requiredAmount: debitAmount,
      };
    }

    // 6. Calculate Platform Fee and Artist Share
    const platformFee = Math.round((amount * PLATFORM_FEE_PERCENT + Number.EPSILON) * 100) / 100;
    const artistShare = Math.round((amount - platformFee + Number.EPSILON) * 100) / 100;

    const rate = EXCHANGE_RATES[selectedCurrency] || 1;
    const amountUSD = Number((artistShare * rate).toFixed(2));
    const invoiceNumber = await getNextInvoiceNumber();

    // 7. Create Paid Transaction
    const transaction = await Transaction.create({
      userId,
      artistId,
      itemId: artistId,
      itemType: "artist-subscription",
      amount,
      platformFee,
      artistShare,
      amountUSD,
      currency: selectedCurrency,
      exchangeRate: rate,
      exchangeRateSource: "static",
      exchangeRateAt: new Date(),
      gateway: "wallet",
      paymentSource: "wallet",
      status: "paid",
      invoiceNumber,
      paidAt: new Date(),
      walletLedgerId: debitResult.ledger?._id,
      metadata: {
        cycle,
        externalSubscriptionId: platformSubId,
        walletId: wallet._id.toString(),
        ledgerId: debitResult.ledger?._id?.toString(),
      },
    });

    // 8. Credit Artist Earnings
    await creditArtistEarnings({
      artistId,
      transactionId: transaction._id,
      amount: artistShare,
      currency: selectedCurrency,
      amountUSD,
      source: "subscription",
    });

    // 9. Activate Subscription
    const daysToAdd = CYCLE_DAYS_MAP[cycle] || 30;
    const validUntil = new Date(Date.now() + daysToAdd * 86400 * 1000);

    const subscription = await Subscription.findOneAndUpdate(
      { userId, artistId },
      {
        userId,
        artistId,
        cycle,
        startedAt: new Date(),
        validUntil,
        status: "active",
        isRecurring: true,
        gateway: "wallet",
        paymentSource: "wallet",
        externalSubscriptionId: platformSubId,
        transactionId: transaction._id,
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await dispatchSubscriptionAnalytics({
      funnelId,
      userId,
      artistId,
      subscriptionId: subscription?._id,
      transactionId: transaction._id,
      platformSubId,
      cycle,
      amount,
      currency: selectedCurrency,
      validUntil,
      isTrial: false,
    });

    // 10. Non-blocking invoice email & notification dispatch (skipped in tests)
    if (process.env.NODE_ENV !== "test") {
      await dispatchSubscriptionSideEffects({
        userId,
        artistId,
        transactionId: transaction._id,
        platformSubId,
        cycle,
        amount,
      }).catch(() => {});
    }

    return {
      success: true,
      isTrial: false,
      message: "Subscription activated successfully using wallet balance",
      subscriptionId: platformSubId,
      validUntil,
      remainingBalance: debitResult.wallet.balance,
      transactionId: transaction._id,
      invoiceNumber,
    };
  },
};
