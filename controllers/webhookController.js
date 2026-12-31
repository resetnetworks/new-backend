import crypto from "crypto";
import { Transaction } from "../models/Transaction.js";
import { Subscription } from "../models/Subscription.js";
import {markTransactionPaid, updateUserAfterPurchase,} from "../services/paymentService.js";
import { WebhookEventLog } from "../models/WebhookEventLog.js";
import { razorpay } from "../utils/razorpay.js";
import { stripe } from "../utils/stripe.js";
import { EXCHANGE_RATES } from "../utils/priceInUSD.js";
import { redisConnection } from "../queue/connection.js";
import { log } from "console";
import { User } from "../models/User.js";
import { sendInvoiceEmail } from "../utils/email.js";
import { razorpayWebhookService } from "../services/razorpayWebhook.js";
import fetch from "node-fetch";

import { transactionRepository } from "../repositories/transaction.js";
import { subscriptionRepository } from "../repositories/subscription.js";
import { userRepository } from "../repositories/user.js";
import {processAndSendInvoice} from "../services/invoiceService.js";
import { EmailService } from "../modules/email-services/email.service.js";
import { getUserEmailById } from "../utils/userEmailLookup.service.js";
import {
  sendSongPurchaseSuccessNotification,
  sendNewSongPurchaseNotification,
  sendNewArtistSubscriberNotification,
  sendArtistSubscriptionSuccessNotification,
} from "../modules/notification-service/notification.service.js";
import { eventDispatcher, EVENT_TYPES, analyticsService } from "../modules/analytics/index.js";
import { walletFundingService } from "../modules/wallet/services/walletFunding.service.js";

const PLATFORM_FEE_PERCENT = 0.15;

export const stripeWebhook = async (req, res) => {
  console.log("📡 Stripe webhook called");

  const signature = req.headers["stripe-signature"];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, signature, endpointSecret);
  } catch (err) {
    console.error("❌ Stripe signature verification failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const eventType = event.type;
  const data = event.data.object;

  // 🧠 Check if this event has already been processed
const existingLog = await WebhookEventLog.findOne({ eventId: event.id });
if (existingLog) {
  console.warn(`⚠️ Duplicate event ${event.id} ignored`);
  return res.status(200).json({ received: true, duplicate: true });
}

// ✅ First time we're seeing this event → save it
await WebhookEventLog.create({
  eventId: event.id,
  type: event.type,
});


  console.log(`📥 Stripe event received: ${eventType}`);

  try {
    switch (eventType) {
      // ✅ One-time payments: songs or albums
      case "payment_intent.succeeded": {
        const metadata = data.metadata || {};
        const transactionId = metadata.transactionId;

        // 🛑 Skip if this is a subscription invoice
        if (data.invoice) {
          console.log("ℹ️ Skipping payment_intent for subscription invoice:", data.id);
          break;
        }

        if (!transactionId) {
          console.warn("⚠️ Missing transactionId in metadata. Skipping.");
          break;
        }

        if (metadata.itemType === "wallet-recharge") {
          await walletFundingService.completeWalletFunding({
            transactionId,
            paymentId: data.id,
            gateway: "stripe",
          });
          console.log("✅ Wallet recharge processed via Stripe:", data.id);
          break;
        }

        const transaction = await markTransactionPaid({
          gateway: "stripe",
          paymentIntentId: data.id,
        });

        if (transaction) {
          await updateUserAfterPurchase(transaction, data.id);
          console.log("✅ One-time payment processed:", data.id);
        } else {
          console.warn("⚠️ Transaction not found or already processed:", transactionId);
        }
        break;
      }

      // ✅ Subscription payment succeeded
      case "invoice.payment_succeeded": {
        const subscriptionId = data.subscription;
        const transaction = await markTransactionPaid({
          gateway: "stripe",
          stripeSubscriptionId: subscriptionId,
        });

        if (transaction) {
          await updateUserAfterPurchase(transaction, subscriptionId);
          console.log("✅ Subscription payment succeeded:", subscriptionId);
        } else {
          console.warn("⚠️ No matching transaction for subscription invoice:", subscriptionId);
        }
        break;
      }

      // ❌ Subscription payment failed
      case "invoice.payment_failed": {
        const subscriptionId = data.subscription;
        await Subscription.findOneAndUpdate(
          { externalSubscriptionId: subscriptionId },
          { status: "failed" }
        );
        console.warn("❌ Subscription payment failed:", subscriptionId);
        break;
      }

      // 🚫 Subscription cancelled (manually or due to end of billing)
      case "customer.subscription.deleted": {
        const subscriptionId = data.id;
        await Subscription.findOneAndUpdate(
          { externalSubscriptionId: subscriptionId },
          { status: "cancelled" }
        );
        console.warn("❌ Subscription cancelled by user or Stripe:", subscriptionId);
        break;
      }

      // ❌ One-time payment failed
      case "payment_intent.payment_failed": {
        const paymentIntentId = data.id;

        console.warn("❌ Stripe: Payment failed for PaymentIntent ID:", paymentIntentId);

        const updated = await Transaction.findOneAndUpdate(
          { paymentIntentId },
          { status: "failed" },
          { new: true }
        );

        if (updated) {
          console.log("🟥 Transaction marked as failed:", updated._id);
        } else {
          console.warn("⚠️ Failed transaction not found in DB:", paymentIntentId);
        }
        break;
      }

      default:
        console.log("ℹ️ Unhandled Stripe event:", eventType);
    }
  } catch (err) {
    console.error("❌ Error processing Stripe webhook:", err.message);
  }

  // ✅ Always respond 200 so Stripe doesn't retry
  res.status(200).json({ received: true });
};


// ---------------------------
// ✅ RAZORPAY WEBHOOK HELPERS & HANDLER
// ---------------------------

async function acquireRazorpayPaymentLock(paymentId, ttlSeconds = 60) {
  if (!paymentId || process.env.NODE_ENV === "test") return true;
  try {
    if (redisConnection?.status === "ready" && typeof redisConnection.set === "function") {
      const result = await redisConnection.set(`lock:rzp_payment_${paymentId}`, "1", "EX", ttlSeconds, "NX");
      return result === "OK";
    }
  } catch (err) {
    // Allow fallback to DB idempotency checks if Redis fails
  }
  return true;
}

async function releaseRazorpayPaymentLock(paymentId) {
  if (!paymentId || process.env.NODE_ENV === "test") return;
  try {
    if (redisConnection?.status === "ready" && typeof redisConnection.del === "function") {
      await redisConnection.del(`lock:rzp_payment_${paymentId}`);
    }
  } catch (err) {
    // Non-fatal lock cleanup failure
  }
}

async function dispatchRazorpaySubscriptionSideEffects({
  transaction,
  subscriptionId,
  isRenewal,
  amount,
}) {
  try {
    const userEmail = await getUserEmailById(transaction.userId);
    await EmailService.sendSubscriptionInvoice({
      userId: transaction.userId,
      userEmail,
      transactionId: transaction._id,
    });
    console.log("📧 Subscription invoice queued for email:", userEmail);
  } catch (emailErr) {
    console.error("⚠️ Failed to dispatch subscription invoice email:", emailErr.message);
  }

  try {
    await sendArtistSubscriptionSuccessNotification({
      userId: transaction.userId,
      artistId: transaction.artistId,
      itemId: transaction.itemId,
      itemType: transaction.itemType,
    });

    if (!isRenewal) {
      await sendNewArtistSubscriberNotification({
        artistId: transaction.artistId,
        subscriberId: transaction.userId,
        itemId: transaction.itemId,
      });
    }
  } catch (notifyErr) {
    console.warn("⚠️ Failed to dispatch subscription notification:", notifyErr.message);
  }

  try {
    eventDispatcher.publish({
      eventName: isRenewal ? EVENT_TYPES.SUBSCRIPTION_RENEWED : EVENT_TYPES.SUBSCRIPTION_STARTED,
      userId: transaction.userId,
      artistId: transaction.artistId,
      properties: {
        transactionId: transaction._id,
        externalSubscriptionId: subscriptionId,
        gateway: "razorpay",
        cycle: transaction.metadata?.cycle,
        ...(amount !== undefined ? { amount } : {}),
      },
    });

    if (!isRenewal && transaction.metadata?.funnelId) {
      await analyticsService.completePaymentFunnel({
        funnelId: transaction.metadata.funnelId,
        gatewaySessionId: subscriptionId,
        userId: transaction.userId,
        artistId: transaction.artistId,
        planId: transaction.metadata?.cycle,
        transactionId: transaction._id,
        amount: transaction.amount,
        currency: transaction.currency || "INR",
        gateway: "razorpay",
      });

      await analyticsService.recordSubscriptionActivated({
        funnelId: transaction.metadata.funnelId,
        subscriptionId: transaction._id,
        externalSubscriptionId: subscriptionId,
        userId: transaction.userId,
        artistId: transaction.artistId,
        cycle: transaction.metadata?.cycle,
      });
    }
  } catch (analyticsErr) {
    console.error("⚠️ Failed to dispatch subscription analytics:", analyticsErr.message);
  }
}

export async function handleRazorpaySubscriptionRenewal({
  subscriptionId,
  paymentId,
  razorpayOrderId = null,
  invoiceId = null,
  amountPaidInPaise,
  currency = "INR",
  existingPendingTxn = null,
}) {
  const subscription = await Subscription.findOne({
    externalSubscriptionId: subscriptionId,
  });

  if (!subscription) {
    console.error("❌ Subscription not found in DB for Razorpay renewal:", subscriptionId);
    return null;
  }

  const amount = Math.round(((Number(amountPaidInPaise) / 100) + Number.EPSILON) * 100) / 100;
  if (!amount || amount <= 0) {
    console.warn("⚠️ Skipping zero-amount Razorpay renewal event:", { subscriptionId, paymentId });
    return null;
  }

  const normalizedCurrency = (currency || "INR").toUpperCase();
  const platformFee = Math.round((amount * PLATFORM_FEE_PERCENT + Number.EPSILON) * 100) / 100;
  const artistShare = Math.round((amount - platformFee + Number.EPSILON) * 100) / 100;
  const rate = EXCHANGE_RATES[normalizedCurrency] || EXCHANGE_RATES.INR;
  const amountUSD = Number((artistShare * rate).toFixed(2));

  const renewalTxn =
    existingPendingTxn ||
    (await Transaction.create({
      userId: subscription.userId,
      artistId: subscription.artistId,
      itemId: subscription.artistId,
      itemType: "artist-subscription",
      amount,
      currency: normalizedCurrency,
      gateway: "razorpay",
      paymentSource: "gateway",
      status: "pending",
      platformFee,
      artistShare,
      amountUSD,
      exchangeRate: rate,
      exchangeRateSource: "static",
      exchangeRateAt: new Date(),
      paymentId,
      ...(razorpayOrderId ? { razorpayOrderId } : {}),
      ...(invoiceId ? { razorpayInvoiceId: invoiceId } : {}),
      metadata: {
        razorpaySubscriptionId: subscriptionId,
        razorpayPaymentId: paymentId,
        ...(invoiceId ? { razorpayInvoiceId: invoiceId } : {}),
        cycle: subscription.cycle,
        isRenewal: true,
      },
    }));

  const paidTxn = await markTransactionPaid({
    gateway: "razorpay",
    transactionId: renewalTxn._id,
    paymentId,
    subscriptionId,
    razorpayOrderId,
  });

  if (!paidTxn) {
    console.error("❌ Failed to mark Razorpay renewal transaction as paid:", renewalTxn._id);
    return null;
  }

  await updateUserAfterPurchase(paidTxn, subscriptionId);
  console.log("🔁 Razorpay subscription renewed & artist credited:", subscriptionId, paidTxn._id);

  await dispatchRazorpaySubscriptionSideEffects({
    transaction: paidTxn,
    subscriptionId,
    isRenewal: true,
    amount,
  });

  return paidTxn;
}

export async function processRazorpaySubscriptionPayment({
  subscriptionId,
  paymentId,
  razorpayOrderId = null,
  invoiceId = null,
  amountPaidInPaise = 0,
  currency = "INR",
}) {
  const lockAcquired = await acquireRazorpayPaymentLock(paymentId);
  if (!lockAcquired) {
    console.log("🔁 Concurrent Razorpay webhook detected for payment, skipping:", paymentId);
    return { transaction: null, alreadyProcessed: true, concurrentSkip: true };
  }

  try {
    // 1. Idempotency check by unique paymentId or invoiceId
    const orConditions = [];
    if (paymentId) {
      orConditions.push({ paymentId }, { "metadata.razorpayPaymentId": paymentId });
    }
    if (invoiceId) {
      orConditions.push({ razorpayInvoiceId: invoiceId }, { "metadata.razorpayInvoiceId": invoiceId });
    }

    const existingByPayment =
      orConditions.length > 0 ? await Transaction.findOne({ $or: orConditions }) : null;

    if (existingByPayment && existingByPayment.status === "paid") {
      console.log("🔁 Razorpay subscription payment already processed:", paymentId);
      return {
        transaction: existingByPayment,
        isRenewal: Boolean(existingByPayment.metadata?.isRenewal),
        alreadyProcessed: true,
      };
    }

    if (existingByPayment && existingByPayment.status === "pending" && existingByPayment.metadata?.isRenewal) {
      const paidTxn = await handleRazorpaySubscriptionRenewal({
        subscriptionId,
        paymentId,
        razorpayOrderId,
        invoiceId,
        amountPaidInPaise,
        currency,
        existingPendingTxn: existingByPayment,
      });
      return { transaction: paidTxn, isRenewal: true, alreadyProcessed: false };
    }

    // 2. Check for an initial checkout pending transaction
    const pendingInitialTxn = await Transaction.findOne({
      "metadata.razorpaySubscriptionId": subscriptionId,
      status: "pending",
    });

    if (pendingInitialTxn) {
      if (paymentId) pendingInitialTxn.paymentId = paymentId;
      if (razorpayOrderId) pendingInitialTxn.razorpayOrderId = razorpayOrderId;
      if (invoiceId) pendingInitialTxn.razorpayInvoiceId = invoiceId;
      pendingInitialTxn.metadata = {
        ...(pendingInitialTxn.metadata || {}),
        ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
        ...(invoiceId ? { razorpayInvoiceId: invoiceId } : {}),
      };
      await pendingInitialTxn.save();

      const transaction = await markTransactionPaid({
        gateway: "razorpay",
        transactionId: pendingInitialTxn._id,
        paymentId,
        subscriptionId,
        razorpayOrderId,
      });

      if (transaction) {
        await updateUserAfterPurchase(transaction, subscriptionId);
        console.log("✅ Subscription payment processed:", subscriptionId);

        await dispatchRazorpaySubscriptionSideEffects({
          transaction,
          subscriptionId,
          isRenewal: false,
          amount: transaction.amount,
        });
      }

      return { transaction, isRenewal: false, alreadyProcessed: false };
    }

    // 3. No pending initial transaction -> recurring renewal or trial conversion
    const paidTxn = await handleRazorpaySubscriptionRenewal({
      subscriptionId,
      paymentId,
      razorpayOrderId,
      invoiceId,
      amountPaidInPaise,
      currency,
    });

    return { transaction: paidTxn, isRenewal: true, alreadyProcessed: false };
  } finally {
    await releaseRazorpayPaymentLock(paymentId);
  }
}

export const razorpayWebhook = async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers["x-razorpay-signature"];
    const rawBody = req.body; // express.raw()

    // ---------------------------
    // 1️⃣ Verify signature
    // ---------------------------
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(rawBody)
      .digest("hex");

    if (signature !== expectedSignature) {
      console.error("❌ Invalid Razorpay signature");
      return res.status(400).json({ message: "Invalid signature" });
    }

    const eventData = JSON.parse(rawBody.toString());
    const event = eventData.event;
    console.log(`📥 Razorpay event received: ${event}`);

    // ---------------------------
    // 2️⃣ Payment Captured (One-time or subscription)
    // ---------------------------
    if (event === "payment.captured") {
      const paymentEntity = eventData.payload.payment.entity;
      const paymentId = paymentEntity.id;
      const razorpayOrderId = paymentEntity.order_id;

      const fullPayment = await razorpay.payments.fetch(paymentId);
      let subscriptionId = null;
      const invoiceId = fullPayment.invoice_id || null;

      if (invoiceId) {
        const invoice = await razorpay.invoices.fetch(invoiceId);
        subscriptionId = invoice.subscription_id;
      }

      if (subscriptionId) {
        await processRazorpaySubscriptionPayment({
          subscriptionId,
          paymentId,
          razorpayOrderId,
          invoiceId,
          amountPaidInPaise: fullPayment.amount ?? paymentEntity.amount,
          currency: fullPayment.currency || paymentEntity.currency || "INR",
        });

        return res.status(200).json({ status: "subscription payment processed" });
      }

      // One-time payment
      const { itemType: type, itemId, userId } = fullPayment.notes || {};
      if (type && itemId && userId) {
        if (type === "wallet-recharge") {
          const rechargeTxn = await Transaction.findOne({ razorpayOrderId });
          if (rechargeTxn) {
            await walletFundingService.completeWalletFunding({
              transactionId: rechargeTxn._id,
              paymentId,
              gateway: "razorpay",
            });
            console.log("✅ Wallet recharge completed via Razorpay webhook:", paymentId);
            return res.status(200).json({ status: "wallet recharge processed" });
          }
        }

        const transaction = await markTransactionPaid({
          gateway: "razorpay",
          paymentId,
          userId,
          itemId,
          type,
          razorpayOrderId,
        });

        if (transaction) {
          await updateUserAfterPurchase(transaction, paymentId);
          console.log("✅ One-time purchase completed:", type, itemId);

          // Non-blocking dispatch to analytics pipeline
          eventDispatcher.publish({
            eventName: EVENT_TYPES.PURCHASE_COMPLETED,
            userId: transaction.userId,
            artistId: transaction.artistId,
            properties: {
              transactionId: transaction._id,
              itemId: transaction.itemId,
              itemType: transaction.itemType,
              amount: transaction.amount,
              amountCents: Math.round(Number(transaction.amount || 0) * 100),
              currency: transaction.currency || "INR",
              gateway: "razorpay",
            },
          });

          // 📧 Send One-Time Invoice via EmailService Queue
          // await processAndSendInvoice(transaction);
          try {
            const userEmail = await getUserEmailById(transaction.userId);
            await EmailService.sendOneTimeInvoice({
              userId: transaction.userId,
              userEmail,
              transactionId: transaction._id,
            });
            console.log("📧 One-time invoice queued for email:", userEmail);

            await sendSongPurchaseSuccessNotification({
              userId: transaction.userId,
              amount: transaction.amount,
              transactionId: transaction._id,
              itemId: transaction.itemId,
              itemType: transaction.itemType,
            });

            await sendNewSongPurchaseNotification({
              artistId: transaction.artistId,
              buyerId: transaction.userId,
              itemId: transaction.itemId,
              itemType: transaction.itemType,
            });
          } catch (emailErr) {
            console.error("⚠️ Failed to dispatch one-time purchase email/notification:", emailErr.message);
          }
        }
      } else {
        console.warn("⚠️ Missing metadata for one-time payment.");
      }

      return res.status(200).json({ status: "payment processed" });
    }

    // ---------------------------
    // 3️⃣ Subscription events
    // ---------------------------
    const subscriptionEvents = [
      "subscription.activated",
      "subscription.charged",
      "subscription.cancelled",
      "subscription.halted",
      "subscription.completed",
      "subscription.authenticated",
    ];

    if (subscriptionEvents.includes(event)) {
      const subId = eventData.payload.subscription.entity.id;

      // Process recurring / charged payment idempotently if included on subscription.charged
      const chargedPayment = eventData.payload?.payment?.entity;
      if (event === "subscription.charged" && chargedPayment?.id) {
        let amountPaidInPaise = chargedPayment.amount;
        let currency = chargedPayment.currency;
        let invoiceId = chargedPayment.invoice_id || null;

        if (amountPaidInPaise === undefined || amountPaidInPaise === null) {
          const fullPayment = await razorpay.payments.fetch(chargedPayment.id);
          amountPaidInPaise = fullPayment?.amount;
          currency = fullPayment?.currency || currency;
          invoiceId = invoiceId || fullPayment?.invoice_id || null;
        }

        await processRazorpaySubscriptionPayment({
          subscriptionId: subId,
          paymentId: chargedPayment.id,
          razorpayOrderId: chargedPayment.order_id || null,
          invoiceId,
          amountPaidInPaise,
          currency: currency || "INR",
        });
      }

      // Fetch latest subscription from Razorpay to get ground-truth status
      const subEntity = await razorpay.subscriptions.fetch(subId);
      const status = subEntity.status; // "active", "completed", "cancelled", "halted", etc.

      switch (status) {
        case "active":
          await Subscription.findOneAndUpdate(
            { externalSubscriptionId: subId },
            { status: "active" }
          );
          console.log("✅ Subscription active:", subId);
          break;

        case "completed":
          await Subscription.findOneAndUpdate(
            { externalSubscriptionId: subId },
            { status: "completed" }
          );
          console.log("✅ Subscription lifecycle completed:", subId);
          break;

        case "cancelled":
        case "halted": {
          const subscriptionData = await Subscription.findOneAndUpdate(
            { externalSubscriptionId: subId },
            { status: "cancelled", isRecurring: false },
            { new: true }
          );
          console.log("❌ Subscription cancelled/halted:", subId);

          if (subscriptionData) {
            // Non-blocking dispatch to analytics pipeline
            eventDispatcher.publish({
              eventName: EVENT_TYPES.SUBSCRIPTION_CANCELLED,
              userId: subscriptionData.userId,
              artistId: subscriptionData.artistId,
              properties: {
                externalSubscriptionId: subId,
                gateway: "razorpay",
              },
            });

            try {
              const userEmail = await getUserEmailById(subscriptionData.userId);
              await EmailService.sendSubscriptionCancelled({
                userId: subscriptionData.userId,
                userEmail,
                subscriptionData,
              });
              console.log("📧 Subscription cancellation email queued for:", userEmail);
            } catch (cancelEmailErr) {
              console.error("⚠️ Failed to dispatch subscription cancellation email:", cancelEmailErr.message);
            }
          }
          break;
        }

        default:
          console.log("ℹ️ Subscription event ignored:", subId, "status:", status);
      }

      return res.status(200).json({ status: "subscription event processed" });
    }

    // ---------------------------
    // 4️⃣ Ignore unknown events
    // ---------------------------
    console.log("⚠️ Ignored unknown event:", event);
    return res.status(200).json({ status: "ignored" });

  } catch (err) {
    console.error("❌ Webhook processing failed:", err);
    return res.status(500).json({ message: "Something went wrong" });
  }
};




// export const razorpayWebhook = async (req, res) => {
//   try {
//     const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
//     const signature = req.headers["x-razorpay-signature"];
//     const rawBody = req.body; // express.raw()

//     // ---------------------------
//     // 1️⃣ Verify signature
//     // ---------------------------
//     const expectedSignature = crypto
//       .createHmac("sha256", secret)
//       .update(rawBody)
//       .digest("hex");

//     if (signature !== expectedSignature) {
//       console.error("❌ Invalid Razorpay signature");
//       return res.status(400).json({ message: "Invalid signature" });
//     }

//     const eventData = JSON.parse(rawBody.toString());
//     const event = eventData.event;
//     console.log(`📥 Razorpay event received: ${event}`);

//     // ---------------------------
//     // 2️⃣ Payment Captured (One-time or subscription)
//     // ---------------------------
//     if (event === "payment.captured") {
//       const paymentEntity = eventData.payload.payment.entity;
//       const paymentId = paymentEntity.id;
//       const razorpayOrderId = paymentEntity.order_id;

//       const fullPayment = await razorpay.payments.fetch(paymentId);

//       let subscriptionId = null;
//       if (fullPayment.invoice_id) {
//         const invoice = await razorpay.invoices.fetch(
//           fullPayment.invoice_id
//         );
//         subscriptionId = invoice.subscription_id;
//       }

//       // ==========================================================
//       // 🔥 ONLY CHANGE: CREATE NEW TRANSACTION FOR EVERY RENEWAL
//       // ==========================================================
//       if (subscriptionId) {
//         const notes = fullPayment.notes || {};
//         console.log("Subscription payment notes:", notes);
//         const subscription = await Subscription.findOne({
//           externalSubscriptionId: subscriptionId,
//         });
//         console.log("Existing subscription found:", subscriptionId, subscription);

//         // 🔹 Create NEW transaction for this renewal
//         const newTransaction = await Transaction.create({
//           userId: notes.userId,
//           itemType: "artist-subscription",
//           itemId: notes.itemId,
//           artistId: notes.artistId,
//           gateway: "razorpay",
//           amount: fullPayment.amount / 100, // paise → INR
//           currency: fullPayment.currency,
//           status: "pending",
//           metadata: {
//             razorpaySubscriptionId: subscriptionId,
//             cycle: notes.cycle,
//             razorpayPaymentId: paymentId,
//             razorpayOrderId,
//           },
//         });

//         // 🔹 Mark THIS transaction as paid (existing logic)
//         const transaction = await markTransactionPaid({
//           gateway: "razorpay",
//           paymentId,
//           subscriptionId,
//           razorpayOrderId,
//         });

//         if (transaction) {
//           await updateUserAfterPurchase(transaction, subscriptionId);
//           console.log(
//             "✅ Subscription renewal processed (new transaction):",
//             subscriptionId
//           );
//         }

//         await processAndSendInvoice(transaction);
//         console.log(
//           "📧 Invoice emailed to user for subscription:",
//           subscriptionId
//         );

//         return res.status(200).json({
//           status: "subscription renewal processed",
//           transactionId: transaction._id,
//         });
//       }

//       // ---------------------------
//       // One-time payment (unchanged)
//       // ---------------------------
//       const { itemType: type, itemId, userId } = fullPayment.notes || {};

//       if (type && itemId && userId) {
//         const transaction = await markTransactionPaid({
//           gateway: "razorpay",
//           paymentId,
//           userId,
//           itemId,
//           type,
//           razorpayOrderId,
//         });

//         if (transaction) {
//           await updateUserAfterPurchase(transaction, paymentId);
//           console.log("✅ One-time purchase completed:", type, itemId);
//           await processAndSendInvoice(transaction);
//           console.log(
//             "📧 Invoice emailed to user for one-time purchase:",
//             type,
//             itemId
//           );
//         }
//       } else {
//         console.warn("⚠️ Missing metadata for one-time payment.");
//       }

//       return res.status(200).json({ status: "payment processed" });
//     }

//     // ---------------------------
//     // 3️⃣ Subscription lifecycle events (UNCHANGED)
//     // ---------------------------
//     const subscriptionEvents = [
//       "subscription.activated",
//       "subscription.charged",
//       "subscription.cancelled",
//       "subscription.halted",
//       "subscription.completed",
//       "subscription.authenticated",
//     ];

//     if (subscriptionEvents.includes(event)) {
//       const subId = eventData.payload.subscription.entity.id;

//       const subEntity = await razorpay.subscriptions.fetch(subId);
//       const status = subEntity.status;

//       switch (status) {
//         case "active":
//           await Subscription.findOneAndUpdate(
//             { externalSubscriptionId: subId },
//             { status: "active" }
//           );
//           console.log("✅ Subscription active:", subId);
//           break;

//         case "completed":
//           await Subscription.findOneAndUpdate(
//             { externalSubscriptionId: subId },
//             { status: "completed" }
//           );
//           console.log("✅ Subscription lifecycle completed:", subId);
//           break;

//         case "cancelled":
//         case "halted":
//           await Subscription.findOneAndUpdate(
//             { externalSubscriptionId: subId },
//             { status: "cancelled" }
//           );
//           console.log("❌ Subscription cancelled/halted:", subId);
//           break;

//         default:
//           console.log(
//             "ℹ️ Subscription event ignored:",
//             subId,
//             "status:",
//             status
//           );
//       }

//       return res.status(200).json({
//         status: "subscription event processed",
//       });
//     }

//     // ---------------------------
//     // 4️⃣ Ignore unknown events
//     // ---------------------------
//     console.log("⚠️ Ignored unknown event:", event);
//     return res.status(200).json({ status: "ignored" });

//   } catch (err) {
//     console.error("❌ Webhook processing failed:", err);
//     return res.status(500).json({ message: "Something went wrong" });
//   }
// };





export const paypalWebhook = async (req, res) => {
  console.log("satellite_antenna: PayPal webhook called");
  try {
    const rawBody = req.body.toString();
    const webhookEvent = JSON.parse(rawBody);
    // :key: Step 1: Verify PayPal signature
    const webhookId = process.env.PAYPAL_WEBHOOK_ID;
    const verificationBody = {
      auth_algo: req.headers["paypal-auth-algo"],
      cert_url: req.headers["paypal-cert-url"],
      transmission_id: req.headers["paypal-transmission-id"],
      transmission_sig: req.headers["paypal-transmission-sig"],
      transmission_time: req.headers["paypal-transmission-time"],
      webhook_id: webhookId,
      webhook_event: webhookEvent,
    };
    // const baseUrl = process.env.PAYPAL_MODE === "live"
    //   ? "https://api-m.paypal.com"
    //   : "https://api-m.sandbox.paypal.com";
    const baseUrl = "https://api-m.paypal.com"
      console.log("baseUrl-----", baseUrl);
    const auth = Buffer.from(
      `${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`
    ).toString("base64");
    const tokenRes = await fetch(`${baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    const { access_token } = await tokenRes.json();
    const verifyRes = await fetch(`${baseUrl}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(verificationBody),
    });
    const verification = await verifyRes.json();
    if (verification.verification_status !== "SUCCESS") {
      console.error(":x: Invalid PayPal signature");
      return res.status(400).json({ message: "Invalid signature" });
    }
    // :white_tick: Step 2: Process event
    const eventType = webhookEvent.event_type;
    console.log(`inbox_tray: PayPal event received: ${eventType}`);
    // :repeat: Subscription flow
    if (eventType === "BILLING.SUBSCRIPTION.ACTIVATED" || eventType === "BILLING.SUBSCRIPTION.RENEWED") {
      const subscriptionId = webhookEvent.resource.id;
      const transaction = await markTransactionPaid({
        gateway: "paypal",
        subscriptionId,
      });
      if (transaction) {
        await updateUserAfterPurchase(transaction, subscriptionId);
        await processAndSendInvoice(transaction);

        // Non-blocking dispatch to analytics pipeline
        eventDispatcher.publish({
          eventName: eventType === "BILLING.SUBSCRIPTION.ACTIVATED" ? EVENT_TYPES.SUBSCRIPTION_STARTED : EVENT_TYPES.SUBSCRIPTION_RENEWED,
          userId: transaction.userId,
          artistId: transaction.artistId,
          properties: {
            transactionId: transaction._id,
            externalSubscriptionId: subscriptionId,
            gateway: "paypal",
            amount: transaction.amount,
          },
        });

        console.log("✅ PayPal subscription activated/renewed");

        try {
          const funnelId = transaction.metadata?.funnelId;
          await analyticsService.completePaymentFunnel({
            funnelId,
            gatewaySessionId: subscriptionId,
            userId: transaction.userId,
            artistId: transaction.artistId,
            planId: transaction.metadata?.cycle,
            transactionId: transaction._id,
            amount: transaction.amount,
            currency: transaction.currency || "USD",
            gateway: "paypal",
            metadata: {
              paypalSubscriptionId: subscriptionId,
            },
          });

          await analyticsService.recordSubscriptionActivated({
            funnelId,
            subscriptionId: transaction._id,
            externalSubscriptionId: subscriptionId,
            userId: transaction.userId,
            artistId: transaction.artistId,
            cycle: transaction.metadata?.cycle,
          });
        } catch (analyticsErr) {
          console.error("[Analytics] Error in PayPal webhook analytics:", analyticsErr.message);
        }
      }
      return res.status(200).json({ status: "subscription processed" });
    }
    // :credit_card: One-time payment flow
    if (eventType === "CHECKOUT.ORDER.APPROVED") {
    console.log("Order approved — awaiting capture");
    // Optionally, you could auto-capture here using the PayPal API.
     return res.status(200).send("Order approved, not yet captured");
   }
    if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
      const { id: paymentId, purchase_units } = webhookEvent.resource;
      // We embed metadata in custom_id
      const notes = purchase_units?.[0]?.custom_id
        ? JSON.parse(purchase_units[0].custom_id)
        : {};
      const { type, itemId, userId } = notes;
      if (!type || !itemId || !userId) {
        console.warn(":warning: Missing metadata for one-time PayPal payment.");
        return res.status(200).send("OK");
      }
      const transaction = await markTransactionPaid({
        gateway: "paypal",
        paymentId,
        userId,
        itemId,
        type,
      });
      if (transaction) {
        await updateUserAfterPurchase(transaction, paymentId);
        await processAndSendInvoice(transaction);

        // Non-blocking dispatch to analytics pipeline
        eventDispatcher.publish({
          eventName: EVENT_TYPES.PURCHASE_COMPLETED,
          userId: transaction.userId,
          artistId: transaction.artistId,
          properties: {
            transactionId: transaction._id,
            itemId: transaction.itemId,
            itemType: transaction.itemType,
            amount: transaction.amount,
            amountCents: Math.round(Number(transaction.amount || 0) * 100),
            currency: transaction.currency || "USD",
            gateway: "paypal",
          },
        });

        console.log("white_tick: One-time PayPal purchase completed:", type, itemId);
      }
      return res.status(200).json({ status: "purchase processed" });
    }
     // :small_blue_diamond: Step 3: Invoice service
    // :x: Subscription ended/cancelled
    if (eventType === "BILLING.SUBSCRIPTION.CANCELLED" || eventType === "BILLING.SUBSCRIPTION.EXPIRED") {
      const sub = await Subscription.findOneAndUpdate(
        { externalSubscriptionId: webhookEvent.resource.id },
        { status: "cancelled" }
      );

      if (sub) {
        // Non-blocking dispatch to analytics pipeline
        eventDispatcher.publish({
          eventName: EVENT_TYPES.SUBSCRIPTION_CANCELLED,
          userId: sub.userId,
          artistId: sub.artistId,
          properties: {
            externalSubscriptionId: webhookEvent.resource.id,
            gateway: "paypal",
          },
        });
      }

      console.log(":x: PayPal subscription cancelled/expired.");
      return res.status(200).json({ status: "ok" });
    }
    // :arrows_anticlockwise: Default → just log
    console.log(":information_source: Ignored PayPal event:", eventType);
    return res.status(200).json({ status: "ignored" });
  } catch (err) {
    console.error(":x: PayPal webhook processing failed:", err);
    return res.status(500).json({ message: "Something went wrong, please try again later" });
  }
};



// export const paypalWebhook = async (req, res) => {
//   console.log("📡 PayPal webhook called");
//   try {
//     const rawBody = req.body.toString();
//     const webhookEvent = JSON.parse(rawBody);

//     // ---------------------------
//     // 1️⃣ Verify PayPal signature (UNCHANGED)
//     // ---------------------------
//     const webhookId = process.env.PAYPAL_WEBHOOK_ID;
//     const verificationBody = {
//       auth_algo: req.headers["paypal-auth-algo"],
//       cert_url: req.headers["paypal-cert-url"],
//       transmission_id: req.headers["paypal-transmission-id"],
//       transmission_sig: req.headers["paypal-transmission-sig"],
//       transmission_time: req.headers["paypal-transmission-time"],
//       webhook_id: webhookId,
//       webhook_event: webhookEvent,
//     };

//     const baseUrl = "https://api-m.sandbox.paypal.com";
//     const auth = Buffer.from(
//       `${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`
//     ).toString("base64");

//     const tokenRes = await fetch(`${baseUrl}/v1/oauth2/token`, {
//       method: "POST",
//       headers: {
//         Authorization: `Basic ${auth}`,
//         "Content-Type": "application/x-www-form-urlencoded",
//       },
//       body: "grant_type=client_credentials",
//     });

//     const { access_token } = await tokenRes.json();

//     const verifyRes = await fetch(
//       `${baseUrl}/v1/notifications/verify-webhook-signature`,
//       {
//         method: "POST",
//         headers: {
//           Authorization: `Bearer ${access_token}`,
//           "Content-Type": "application/json",
//         },
//         body: JSON.stringify(verificationBody),
//       }
//     );

//     const verification = await verifyRes.json();

//     if (verification.verification_status !== "SUCCESS") {
//       console.error("❌ Invalid PayPal signature");
//       return res.status(400).json({ message: "Invalid signature" });
//     }

//     // ---------------------------
//     // 2️⃣ Process event
//     // ---------------------------
//     const eventType = webhookEvent.event_type;
//     console.log(`📥 PayPal event received: ${eventType}`);

//     // ==========================================================
//     // 🔥 ONLY CHANGE: CREATE NEW TRANSACTION FOR SUB RENEWAL
//     // ==========================================================
//     if (
//       eventType === "BILLING.SUBSCRIPTION.ACTIVATED" ||
//       eventType === "BILLING.SUBSCRIPTION.RENEWED"
//     ) {
//       const subscriptionId = webhookEvent.resource.id;
//       const notes = webhookEvent.resource.custom_id
//         ? JSON.parse(webhookEvent.resource.custom_id)
//         : {};

//       // 🔹 Create NEW transaction for this renewal
//       await Transaction.create({
//         userId: notes.userId,
//         itemType: "artist-subscription",
//         itemId: notes.itemId,
//         artistId: notes.artistId,
//         gateway: "paypal",
//         amount: webhookEvent.resource.billing_info?.last_payment?.amount?.value,
//         currency: webhookEvent.resource.billing_info?.last_payment?.amount?.currency_code,
//         status: "pending",
//         metadata: {
//           paypalSubscriptionId: subscriptionId,
//           cycle: notes.cycle,
//         },
//       });

//       // 🔹 Mark THIS transaction as paid (existing logic)
//       const transaction = await markTransactionPaid({
//         gateway: "paypal",
//         subscriptionId,
//       });

//       if (transaction) {
//         await updateUserAfterPurchase(transaction, subscriptionId);
//         await processAndSendInvoice(transaction);
//         console.log("✅ PayPal subscription renewal processed (new transaction)");
//       }

//       return res.status(200).json({ status: "subscription processed" });
//     }

//     // ---------------------------
//     // One-time payment (UNCHANGED)
//     // ---------------------------
//     if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
//       const { id: paymentId, purchase_units } = webhookEvent.resource;
//       const notes = purchase_units?.[0]?.custom_id
//         ? JSON.parse(purchase_units[0].custom_id)
//         : {};

//       const { type, itemId, userId } = notes;
//       if (!type || !itemId || !userId) {
//         console.warn("⚠️ Missing metadata for PayPal purchase");
//         return res.status(200).send("OK");
//       }

//       const transaction = await markTransactionPaid({
//         gateway: "paypal",
//         paymentId,
//         userId,
//         itemId,
//         type,
//       });

//       if (transaction) {
//         await updateUserAfterPurchase(transaction, paymentId);
//         await processAndSendInvoice(transaction);
//         console.log("✅ PayPal one-time purchase completed:", type, itemId);
//       }

//       return res.status(200).json({ status: "purchase processed" });
//     }

//     // ---------------------------
//     // Subscription cancelled (UNCHANGED)
//     // ---------------------------
//     if (
//       eventType === "BILLING.SUBSCRIPTION.CANCELLED" ||
//       eventType === "BILLING.SUBSCRIPTION.EXPIRED"
//     ) {
//       await Subscription.findOneAndUpdate(
//         { externalSubscriptionId: webhookEvent.resource.id },
//         { status: "cancelled" }
//       );
//       console.log("❌ PayPal subscription cancelled/expired");
//       return res.status(200).json({ status: "ok" });
//     }

//     console.log("ℹ️ Ignored PayPal event:", eventType);
//     return res.status(200).json({ status: "ignored" });

//   } catch (err) {
//     console.error("❌ PayPal webhook processing failed:", err);
//     return res.status(500).json({
//       message: "Something went wrong, please try again later",
//     });
//   }
// };