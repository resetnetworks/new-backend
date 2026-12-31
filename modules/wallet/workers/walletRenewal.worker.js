import { Worker } from "bullmq";
import { redisConnection } from "../../../queue/connection.js";
import { WALLET_RENEWAL_QUEUE_NAME, scheduleRenewalSweep } from "../queue/walletRenewal.queue.js";
import { walletRenewalService } from "../services/walletRenewal.service.js";

let walletRenewalWorker = null;

if (process.env.NODE_ENV !== "test") {
  walletRenewalWorker = new Worker(
    WALLET_RENEWAL_QUEUE_NAME,
    async (job) => {
      console.log(`[WalletRenewalWorker] Processing job ${job.name} (ID: ${job.id})`);

      if (job.name === "sweep-due-renewals") {
        const results = await walletRenewalService.processAllDueRenewals();
        console.log("[WalletRenewalWorker] Sweep completed:", results);
        return results;
      }

      if (job.name === "renew-single-subscription") {
        const { subscriptionId } = job.data;
        const result = await walletRenewalService.renewSingleSubscription(subscriptionId);
        console.log(`[WalletRenewalWorker] Renewal result for ${subscriptionId}:`, result);
        return result;
      }

      console.warn(`[WalletRenewalWorker] Unknown job type: ${job.name}`);
      return { skipped: true };
    },
    {
      connection: redisConnection,
      concurrency: 5,
    }
  );

  walletRenewalWorker.on("completed", (job) => {
    console.log(`[WalletRenewalWorker] Job ${job.id} completed successfully`);
  });

  walletRenewalWorker.on("failed", (job, err) => {
    console.error(`[WalletRenewalWorker] Job ${job?.id} failed:`, err.message);
  });

  // Automatically register the hourly sweep schedule on startup
  scheduleRenewalSweep().catch((err) =>
    console.error("[WalletRenewalWorker] Failed to initialize repeatable sweep:", err.message)
  );
}

export { walletRenewalWorker };
