import { Queue } from "bullmq";
import { redisConnection } from "../../../queue/connection.js";

export const WALLET_RENEWAL_QUEUE_NAME = "wallet-renewal-queue";

export const walletRenewalQueue = new Queue(WALLET_RENEWAL_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: false,
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 5000,
    },
  },
});

/**
 * Schedules a recurring sweep of all expiring wallet subscriptions.
 * Defaults to running every hour.
 */
export const scheduleRenewalSweep = async (cron = "0 * * * *") => {
  if (process.env.NODE_ENV === "test") return;

  await walletRenewalQueue.add(
    "sweep-due-renewals",
    {},
    {
      repeat: {
        pattern: cron,
      },
      jobId: "recurring-wallet-renewal-sweep",
    }
  );
  console.log("🕒 Scheduled wallet renewal sweep cron job:", cron);
};

/**
 * Triggers an immediate renewal evaluation for a specific subscription.
 */
export const addSingleRenewalJob = async (subscriptionId) => {
  return await walletRenewalQueue.add(
    "renew-single-subscription",
    { subscriptionId },
    {
      jobId: `renew-sub-${subscriptionId}-${Date.now()}`,
    }
  );
};
