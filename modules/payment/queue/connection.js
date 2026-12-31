import IORedis from "ioredis";

export const redisConnection =
  process.env.NODE_ENV === "test"
    ? {
        status: "ready",
        on: () => {},
        once: () => {},
        emit: () => {},
        quit: async () => {},
        disconnect: () => {},
      }
    : new IORedis({
        host: process.env.REDIS_HOST || "127.0.0.1",
        port: process.env.REDIS_PORT || 6379,
        maxRetriesPerRequest: null, // important for BullMQ
      });
