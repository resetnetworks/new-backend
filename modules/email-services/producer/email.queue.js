import { Queue } from "bullmq";
import { redisConnection } from "./email.connection.js";

export const EMAIL_QUEUE_NAME = "email-queue";

export const emailQueue =
  process.env.NODE_ENV === "test"
    ? { add: async () => {}, close: async () => {}, getJobs: async () => [] }
    : new Queue(EMAIL_QUEUE_NAME, {
        connection: redisConnection,
      });