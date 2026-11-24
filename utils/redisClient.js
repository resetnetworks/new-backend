import Redis from "ioredis";


const redis =
  process.env.NODE_ENV === "test"
    ? {
        status: "ready",
        on: () => {},
        once: () => {},
        emit: () => {},
        get: async () => null,
        set: async () => "OK",
        del: async () => 1,
        quit: async () => {},
        disconnect: () => {},
      }
    : new Redis(
        {
          host: process.env.REDIS_HOST || "127.0.0.1", // fallback
          port: process.env.REDIS_PORT || 6379,
        },
        {
          maxRetriesPerRequest: null,
        }
      );

// Optional: log connection events
redis.on("connect", () => console.log("✅ Redis connected"));
redis.on("error", (err) => console.error("❌ Redis error:", err));

export const getCached = async (key) => {
  const data = await redis.get(key);
  return data ? JSON.parse(data) : null;
};

export const setCached = async (key, value, ttl = 60) => {
  await redis.set(key, JSON.stringify(value), "EX", ttl);
};

export default redis;