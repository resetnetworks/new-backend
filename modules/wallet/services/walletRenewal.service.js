import { Subscription } from "../../../models/Subscription.js";
import { Transaction } from "../../../models/Transaction.js";
import { Artist } from "../../../models/Artist.js";
import { walletService } from "./wallet.service.js";
import { creditArtistEarnings } from "../../artist-payout/services/artistEarningService.js";
import { getNextInvoiceNumber } from "../../../utils/invoiceNumber.js";
import { EXCHANGE_RATES } from "../../../utils/priceInUSD.js";
import {
  convertWalletCurrencyAmount,
  DEFAULT_WALLET_CURRENCY,
  normalizeCurrency,
} from "../domain/money.js";

const PLATFORM_FEE_PERCENT = 0.15;
const MAX_FAILED_ATTEMPTS = 3;

const CYCLE_DAYS_MAP = {
  "1m": 30,
  "3m": 90,
  "6m": 180,
  "12m": 365,
};

/**
 * Distributed Lock helper using Redis (falls back safely if Redis unavailable in test)
 */
async function acquireDistributedLock(key, ttlSeconds = 60) {
  if (process.env.NODE_ENV === "test") return true;

  try {
    const { redisConnection } = await import("../../../queue/connection.js");
    if (!redisConnection || redisConnection.status !== "ready") {
      return true;
    }
    const result = await redisConnection.set(`lock:${key}`, "1", "EX", ttlSeconds, "NX");
    return result === "OK";
  } catch (err) {
    return true;
  }
}

async function releaseDistributedLock(key) {
  if (process.env.NODE_ENV === "test") return;

  try {
    const { redisConnection } = await import("../../../queue/connection.js");
    if (redisConnection && redisConnection.status === "ready") {
      await redisConnection.del(`lock:${key}`);
    }
  } catch (err) {
    // Ignore error on release
  }
}

/**
 * Dispatches non-blocking side-effects on renewal (invoice email, notifications, analytics)
 */
async function dispatchRenewalSideEffects({
  userId,
  artistId,
  transactionId,
  subscriptionId,
  cycle,
  amount,
}) {
  if (process.env.NODE_ENV === "test") return;

  try {
    const { getUserEmailById } = await import("../../../utils/userEmailLookup.service.js");
    const { EmailService } = await import("../../email-services/email.service.js");
    const { eventDispatcher, EVENT_TYPES } = await import("../../analytics/index.js");

    const userEmail = await getUserEmailById(userId);
    if (userEmail) {
      await EmailService.sendSubscriptionInvoice({
        userId,
        userEmail,
        transactionId,
      }).catch((err) => console.warn("Email queue dispatch skipped:", err.message));
    }

    eventDispatcher.publish({
      eventName: EVENT_TYPES.SUBSCRIPTION_RENEWED,
      userId,
      artistId,
      properties: {
        transactionId,
        externalSubscriptionId: subscriptionId,
        gateway: "wallet",
        cycle,
        amount,
      },
    });
  } catch (err) {
    console.warn("Non-fatal renewal side-effect warning:", err.message);
  }
}

export const walletRenewalService = {
  /**
   * Processes renewal for a single wallet-funded subscription.
   * Concurrency-locked, strictly idempotent, zero partial debit on insufficient funds.
   */
  async renewSingleSubscription(subscriptionId) {
    const lockKey = `renew_sub_${subscriptionId}`;
    const lockAcquired = await acquireDistributedLock(lockKey, 120);

    if (!lockAcquired) {
      return {
        success: false,
        reason: "CONCURRENT_LOCK_ACQUIRED",
        message: "Another renewal worker is currently processing this subscription",
      };
    }

    try {
      const subscription = await Subscription.findById(subscriptionId);
      if (!subscription) {
        return { success: false, reason: "SUBSCRIPTION_NOT_FOUND" };
      }

      if (
        subscription.status === "cancelled" ||
        subscription.status === "expired" ||
        !subscription.isRecurring
      ) {
        return {
          success: false,
          reason: "SUBSCRIPTION_NOT_RENEWABLE",
          status: subscription.status,
        };
      }

      if (subscription.paymentSource !== "wallet") {
        return {
          success: false,
          reason: "NOT_WALLET_SUBSCRIPTION",
          gateway: subscription.gateway,
        };
      }

      // Idempotency check: Formulate unique cycle renewal key
      const cycleTimestamp = subscription.validUntil ? subscription.validUntil.getTime() : 0;
      const renewalIdempotencyKey = `renew_wallet_${subscription._id}_${cycleTimestamp}`;

      const existingRenewalTxn = await Transaction.findOne({
        "metadata.renewalIdempotencyKey": renewalIdempotencyKey,
      });

      if (existingRenewalTxn) {
        return {
          success: true,
          alreadyProcessed: true,
          transaction: existingRenewalTxn,
          subscription,
        };
      }

      // Resolve Artist and Plan Pricing
      const artist = await Artist.findById(subscription.artistId);
      if (!artist) {
        return { success: false, reason: "ARTIST_NOT_FOUND" };
      }

      const cycle = subscription.cycle || "1m";
      const plan = artist.subscriptionPlans?.find((p) => p.cycle === cycle);
      if (!plan) {
        return { success: false, reason: "PLAN_NOT_FOUND" };
      }

      const amount = plan.basePrice?.amount || 0;
      const currency = plan.basePrice?.currency || DEFAULT_WALLET_CURRENCY;

      if (!amount || amount <= 0) {
        return { success: false, reason: "INVALID_PLAN_PRICE" };
      }

      // Check User Wallet Balance (convert plan currency into wallet base currency when different)
      const wallet = await walletService.getWallet(subscription.userId);
      const walletCurrency = normalizeCurrency(
        wallet.currency || currency,
        { defaultCurrency: DEFAULT_WALLET_CURRENCY }
      );
      const debitConversion = convertWalletCurrencyAmount({
        amount,
        fromCurrency: currency,
        toCurrency: walletCurrency,
      });
      const debitAmount = debitConversion.amount;

      // ========================================================
      // CASE 1: SUFFICIENT WALLET BALANCE -> ATOMIC DEBIT & RENEW
      // ========================================================
      if (wallet.balance >= debitAmount) {
        const debitResult = await walletService.debitWallet({
          userId: subscription.userId,
          amount: debitAmount,
          currency: walletCurrency,
          purpose: "subscription_renewal",
          referenceId: subscription._id.toString(),
          idempotencyKey: renewalIdempotencyKey,
          description: `Subscription renewal for ${artist.name || "Artist"} (${cycle})`,
          metadata: {
            subscriptionId: subscription._id.toString(),
            artistId: artist._id.toString(),
            cycle,
            planAmount: amount,
            planCurrency: currency,
            fxRate: debitConversion.fxRate,
          },
        });

        if (!debitResult.success) {
          return {
            success: false,
            reason: debitResult.reason,
            message: debitResult.message,
          };
        }

        const platformFee = Math.round((amount * PLATFORM_FEE_PERCENT + Number.EPSILON) * 100) / 100;
        const artistShare = Math.round((amount - platformFee + Number.EPSILON) * 100) / 100;

        const rate = EXCHANGE_RATES[currency.toUpperCase()] || 1;
        const amountUSD = Number((artistShare * rate).toFixed(2));
        const invoiceNumber = await getNextInvoiceNumber();

        // Create Paid Transaction
        const transaction = await Transaction.create({
          userId: subscription.userId,
          artistId: subscription.artistId,
          itemId: subscription.artistId,
          itemType: "artist-subscription",
          amount,
          currency: currency.toUpperCase(),
          gateway: "wallet",
          paymentSource: "wallet",
          status: "paid",
          platformFee,
          artistShare,
          amountUSD,
          exchangeRate: rate,
          exchangeRateSource: "static",
          exchangeRateAt: new Date(),
          invoiceNumber,
          paidAt: new Date(),
          walletLedgerId: debitResult.ledger?._id,
          metadata: {
            cycle,
            renewalIdempotencyKey,
            externalSubscriptionId: subscription.externalSubscriptionId,
            walletId: wallet._id.toString(),
            isRenewal: true,
          },
        });

        // Credit Artist Earnings
        await creditArtistEarnings({
          artistId: subscription.artistId,
          transactionId: transaction._id,
          amount: artistShare,
          currency: currency.toUpperCase(),
          amountUSD,
          source: "subscription",
        });

        // Extend Subscription Validity
        const daysToAdd = CYCLE_DAYS_MAP[cycle] || 30;
        const now = new Date();
        const baseDate = subscription.validUntil > now ? subscription.validUntil : now;
        const newValidUntil = new Date(baseDate.getTime() + daysToAdd * 86400 * 1000);

        subscription.validUntil = newValidUntil;
        subscription.status = "active";
        subscription.isTrial = false;
        subscription.failedRenewalAttempts = 0;
        subscription.lastRenewalAttemptAt = new Date();
        subscription.transactionId = transaction._id;
        await subscription.save();

        dispatchRenewalSideEffects({
          userId: subscription.userId,
          artistId: subscription.artistId,
          transactionId: transaction._id,
          subscriptionId: subscription.externalSubscriptionId,
          cycle,
          amount,
        });

        return {
          success: true,
          renewed: true,
          method: "wallet",
          subscription,
          transaction,
          remainingBalance: debitResult.wallet.balance,
        };
      }

      // ========================================================
      // CASE 2: INSUFFICIENT WALLET BALANCE -> GATEWAY FALLBACK CHECK
      // ========================================================
      // Strict rule: Zero partial debit. Wallet balance remains untouched.

      if (subscription.fallbackGateway) {
        const fallbackResult = await this.attemptGatewayFallback({
          subscription,
          artist,
          amount,
          currency,
          cycle,
          renewalIdempotencyKey,
        });

        if (fallbackResult.success) {
          return fallbackResult;
        }

        if (fallbackResult.attempted) {
          return {
            success: false,
            reason: "GATEWAY_FALLBACK_FAILED",
            error: fallbackResult.error,
            availableBalance: wallet.balance,
            requiredAmount: amount,
            failedAttempts: subscription.failedRenewalAttempts,
            status: subscription.status,
          };
        }

        if (fallbackResult.reason === "NO_RECURRING_AUTHORIZATION") {
          subscription.lastRenewalAttemptAt = new Date();
          subscription.failedRenewalAttempts = (subscription.failedRenewalAttempts || 0) + 1;
          if (
            subscription.validUntil < new Date() &&
            subscription.failedRenewalAttempts >= MAX_FAILED_ATTEMPTS
          ) {
            subscription.status = "expired";
          }
          await subscription.save();

          return {
            success: false,
            reason: "NO_RECURRING_AUTHORIZATION",
            message: fallbackResult.message,
            availableBalance: wallet.balance,
            requiredAmount: amount,
            failedAttempts: subscription.failedRenewalAttempts,
            status: subscription.status,
          };
        }
      }

      // No fallback gateway configured or authorization absent
      subscription.lastRenewalAttemptAt = new Date();
      subscription.failedRenewalAttempts = (subscription.failedRenewalAttempts || 0) + 1;

      const isGracePeriodOver =
        subscription.validUntil < new Date() &&
        subscription.failedRenewalAttempts >= MAX_FAILED_ATTEMPTS;

      if (isGracePeriodOver) {
        subscription.status = "expired";
      }

      await subscription.save();

      return {
        success: false,
        reason: "INSUFFICIENT_WALLET_BALANCE",
        message: `Insufficient wallet balance for renewal. Available: ${wallet.balance} ${wallet.currency}, Required: ${amount} ${currency}`,
        availableBalance: wallet.balance,
        requiredAmount: amount,
        failedAttempts: subscription.failedRenewalAttempts,
        status: subscription.status,
      };
    } finally {
      await releaseDistributedLock(lockKey);
    }
  },

  /**
   * Attempts off-session gateway fallback charge when authorized mandate exists.
   * Never charges without valid recurring authorization.
   */
  async attemptGatewayFallback({
    subscription,
    artist,
    amount,
    currency,
    cycle,
    renewalIdempotencyKey,
  }) {
    const { fallbackGateway, fallbackPaymentMethodId, userId, artistId } = subscription;

    if (!fallbackGateway) {
      return { success: false, attempted: false, reason: "NO_FALLBACK_GATEWAY" };
    }

    if (!fallbackPaymentMethodId) {
      // Per Requirement 5: Do not implement unauthorized automatic charges
      return {
        success: false,
        attempted: false,
        reason: "NO_RECURRING_AUTHORIZATION",
        message: `No saved recurring authorization found for ${fallbackGateway}`,
      };
    }

    // ==========================================
    // STRIPE RECURRING OFF-SESSION CHARGE
    // ==========================================
    if (fallbackGateway === "stripe") {
      try {
        const { User } = await import("../../../models/User.js");
        const user = await User.findById(userId);
        if (!user || !user.stripeCustomerId) {
          return {
            success: false,
            attempted: false,
            reason: "NO_RECURRING_AUTHORIZATION",
            message: "Missing Stripe customer record for recurring charge",
          };
        }

        const { stripe } = await import("../../../utils/stripe.js");

        const paymentIntent = await stripe.paymentIntents.create({
          amount: Math.round(amount * 100),
          currency: currency.toLowerCase(),
          customer: user.stripeCustomerId,
          payment_method: fallbackPaymentMethodId,
          off_session: true,
          confirm: true,
          description: `Subscription renewal fallback for ${artist.name || "Artist"}`,
          metadata: {
            subscriptionId: subscription._id.toString(),
            artistId: artistId.toString(),
            cycle,
            isFallback: "true",
          },
        });

        if (paymentIntent.status !== "succeeded") {
          subscription.lastRenewalAttemptAt = new Date();
          subscription.failedRenewalAttempts = (subscription.failedRenewalAttempts || 0) + 1;
          await subscription.save();

          return {
            success: false,
            attempted: true,
            error: `Stripe off-session payment failed with status: ${paymentIntent.status}`,
          };
        }

        // Gateway charge succeeded in full!
        const platformFee = Math.round((amount * PLATFORM_FEE_PERCENT + Number.EPSILON) * 100) / 100;
        const artistShare = Math.round((amount - platformFee + Number.EPSILON) * 100) / 100;
        const rate = EXCHANGE_RATES[currency.toUpperCase()] || 1;
        const amountUSD = Number((artistShare * rate).toFixed(2));
        const invoiceNumber = await getNextInvoiceNumber();

        // Create Paid Transaction
        const transaction = await Transaction.create({
          userId,
          artistId,
          itemId: artistId,
          itemType: "artist-subscription",
          amount,
          currency: currency.toUpperCase(),
          gateway: "stripe",
          paymentSource: "gateway",
          status: "paid",
          platformFee,
          artistShare,
          amountUSD,
          exchangeRate: rate,
          exchangeRateSource: "static",
          exchangeRateAt: new Date(),
          invoiceNumber,
          paidAt: new Date(),
          paymentIntentId: paymentIntent.id,
          metadata: {
            cycle,
            renewalIdempotencyKey,
            externalSubscriptionId: subscription.externalSubscriptionId,
            isFallbackRenewal: true,
          },
        });

        // Credit Artist Earnings
        await creditArtistEarnings({
          artistId,
          transactionId: transaction._id,
          amount: artistShare,
          currency: currency.toUpperCase(),
          amountUSD,
          source: "subscription",
        });

        // Extend Subscription Validity
        const daysToAdd = CYCLE_DAYS_MAP[cycle] || 30;
        const now = new Date();
        const baseDate = subscription.validUntil > now ? subscription.validUntil : now;
        subscription.validUntil = new Date(baseDate.getTime() + daysToAdd * 86400 * 1000);
        subscription.status = "active";
        subscription.isTrial = false;
        subscription.failedRenewalAttempts = 0;
        subscription.lastRenewalAttemptAt = new Date();
        subscription.transactionId = transaction._id;
        await subscription.save();

        dispatchRenewalSideEffects({
          userId,
          artistId,
          transactionId: transaction._id,
          subscriptionId: subscription.externalSubscriptionId,
          cycle,
          amount,
        });

        return {
          success: true,
          attempted: true,
          renewed: true,
          method: "gateway_fallback",
          gateway: "stripe",
          transaction,
          subscription,
        };
      } catch (err) {
        subscription.lastRenewalAttemptAt = new Date();
        subscription.failedRenewalAttempts = (subscription.failedRenewalAttempts || 0) + 1;
        await subscription.save();

        return {
          success: false,
          attempted: true,
          error: err.message,
        };
      }
    }

    // ==========================================
    // RAZORPAY OFF-SESSION RECURRING MANDATE
    // ==========================================
    if (fallbackGateway === "razorpay") {
      // In Razorpay, recurring off-session charges require an authorized e-mandate token.
      // Normal UPI or one-time orders cannot be auto-charged.
      subscription.lastRenewalAttemptAt = new Date();
      subscription.failedRenewalAttempts = (subscription.failedRenewalAttempts || 0) + 1;
      await subscription.save();

      return {
        success: false,
        attempted: false,
        reason: "NO_RECURRING_AUTHORIZATION",
        message: "Razorpay recurring fallback requires a pre-registered e-mandate token",
      };
    }

    return {
      success: false,
      attempted: false,
      reason: "NO_RECURRING_AUTHORIZATION",
      message: `Unsupported fallback gateway: ${fallbackGateway}`,
    };
  },

  /**
   * Sweeps all due wallet-funded subscriptions and renews them.
   */
  async processAllDueRenewals(bufferMinutes = 60) {
    const bufferThreshold = new Date(Date.now() + bufferMinutes * 60 * 1000);

    const dueSubscriptions = await Subscription.find({
      paymentSource: "wallet",
      status: { $in: ["active", "trialing"] },
      validUntil: { $lte: bufferThreshold },
      isRecurring: true,
    });

    const results = {
      totalDue: dueSubscriptions.length,
      renewed: 0,
      failed: 0,
      details: [],
    };

    for (const sub of dueSubscriptions) {
      try {
        const result = await this.renewSingleSubscription(sub._id);
        results.details.push({
          subscriptionId: sub._id,
          result,
        });

        if (result.success && result.renewed) {
          results.renewed++;
        } else {
          results.failed++;
        }
      } catch (err) {
        results.failed++;
        results.details.push({
          subscriptionId: sub._id,
          error: err.message,
        });
      }
    }

    return results;
  },
};
