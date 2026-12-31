import { Queue } from "bullmq";
import { redisConnection } from "./connection.js";

const defaultOptions = {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: false,
  },
};

export const emailQueue =
  process.env.NODE_ENV === "test"
    ? { add: async () => {}, close: async () => {} }
    : new Queue("emailQueue", defaultOptions);

export const notificationQueue =
  process.env.NODE_ENV === "test"
    ? { add: async () => {}, close: async () => {} }
    : new Queue("notificationQueue", defaultOptions);