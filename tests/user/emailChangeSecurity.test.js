import { jest } from "@jest/globals";
import request from "supertest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import app from "../../app.js";
import { User } from "../../models/User.js";
import { EmailService } from "../../modules/email-services/email.service.js";
import redis from "../../utils/redisClient.js";
import { analyticsQueue } from "../../modules/analytics/infrastructure/analytics.queue.js";
import { analyticsWorker } from "../../modules/analytics/infrastructure/analytics.worker.js";

describe("Email Change & Verification Security (/api/users/change-email & /api/users/verify-email-change)", () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const attackerId = new mongoose.Types.ObjectId().toString();
  const secret = process.env.jwt_secret || "test_jwt_secret";

  const userToken = jwt.sign(
    { id: userId, role: "user", artistId: null, roleVersion: 1 },
    secret
  );
  const attackerToken = jwt.sign(
    { id: attackerId, role: "user", artistId: null, roleVersion: 1 },
    secret
  );

  let redisStore;

  beforeEach(() => {
    redisStore = new Map();
    jest.spyOn(redis, "get").mockImplementation(async (key) => redisStore.get(key) ?? null);
    jest.spyOn(redis, "set").mockImplementation(async (key, val) => {
      redisStore.set(key, val);
      return "OK";
    });
    jest.spyOn(redis, "del").mockImplementation(async (key) => {
      redisStore.delete(key);
      return 1;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await analyticsQueue.close();
    await analyticsWorker.close();
  });

  function mockAuthenticatedUser(doc) {
    jest.spyOn(User, "findById").mockImplementation((id) => {
      const idStr = String(id);
      const matched = idStr === String(doc._id) ? doc : null;
      return {
        select: jest.fn().mockResolvedValue(matched),
        then: (resolve, reject) => Promise.resolve(matched).then(resolve, reject),
      };
    });
  }

  test("rejects unauthenticated requests to change-email and verify-email-change with 401", async () => {
    const emailSpy = jest.spyOn(EmailService, "sendEmailChange").mockResolvedValue({});

    const res1 = await request(app)
      .post("/api/users/change-email")
      .send({ email: "victim@example.com", newEmail: "attacker@example.com" });
    expect(res1.status).toBe(401);

    const res2 = await request(app)
      .post("/api/users/verify-email-change")
      .send({ email: "victim@example.com", otp: "123456" });
    expect(res2.status).toBe(401);

    expect(emailSpy).not.toHaveBeenCalled();
  });

  test("blocks an authenticated attacker from targeting another user's email", async () => {
    const attackerDoc = {
      _id: attackerId,
      email: "attacker@example.com",
      role: "user",
      roleVersion: 1,
      toObject: () => ({ _id: attackerId, email: "attacker@example.com", role: "user", roleVersion: 1 }),
    };
    mockAuthenticatedUser(attackerDoc);
    const emailSpy = jest.spyOn(EmailService, "sendEmailChange").mockResolvedValue({});

    const res = await request(app)
      .post("/api/users/change-email")
      .set("Authorization", `Bearer ${attackerToken}`)
      .send({ email: "victim@example.com", newEmail: "hijack@example.com" });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/does not match/i);
    expect(emailSpy).not.toHaveBeenCalled();
  });

  test("rejects email change if newEmail is already used by another account (409)", async () => {
    const userDoc = {
      _id: userId,
      email: "old@example.com",
      role: "user",
      roleVersion: 1,
      toObject: () => ({ _id: userId, email: "old@example.com", role: "user", roleVersion: 1 }),
    };
    mockAuthenticatedUser(userDoc);
    jest.spyOn(User, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ _id: attackerId }),
      }),
    });
    const emailSpy = jest.spyOn(EmailService, "sendEmailChange").mockResolvedValue({});

    const res = await request(app)
      .post("/api/users/change-email")
      .set("Authorization", `Bearer ${userToken}`)
      .send({ newEmail: "taken@example.com" });

    expect(res.status).toBe(409);
    expect(emailSpy).not.toHaveBeenCalled();
  });

  test("sends OTP to OLD verified email, enforces attempt limit, and bumps roleVersion on verify", async () => {
    const saveMock = jest.fn().mockResolvedValue(true);
    const userDoc = {
      _id: userId,
      email: "old@example.com",
      role: "user",
      roleVersion: 1,
      save: saveMock,
      toObject: () => ({ _id: userId, email: "old@example.com", role: "user", roleVersion: 1 }),
    };
    mockAuthenticatedUser(userDoc);
    jest.spyOn(User, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });
    const emailSpy = jest.spyOn(EmailService, "sendEmailChange").mockResolvedValue({});

    // 1. Initiate email change
    const initRes = await request(app)
      .post("/api/users/change-email")
      .set("Authorization", `Bearer ${userToken}`)
      .send({ newEmail: "  NewUser@Example.com  " });

    expect(initRes.status).toBe(200);
    expect(emailSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        toEmail: "old@example.com",
        newEmail: "newuser@example.com",
      })
    );

    const stored = JSON.parse(redisStore.get(`email_change:${userId}`));
    expect(stored.otp).toMatch(/^\d{6}$/);

    // 2. Wrong OTP fails and tracks attempts
    const badRes = await request(app)
      .post("/api/users/verify-email-change")
      .set("Authorization", `Bearer ${userToken}`)
      .send({ otp: "000000" });
    expect(badRes.status).toBe(400);

    // 3. Valid OTP updates email, bumps roleVersion, and clears Redis key
    const verifyRes = await request(app)
      .post("/api/users/verify-email-change")
      .set("Authorization", `Bearer ${userToken}`)
      .send({ otp: stored.otp });

    expect(verifyRes.status).toBe(200);
    expect(userDoc.email).toBe("newuser@example.com");
    expect(userDoc.roleVersion).toBe(2);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(redisStore.has(`email_change:${userId}`)).toBe(false);
  });

  test("invalidates OTP after 5 wrong attempts", async () => {
    const userDoc = {
      _id: userId,
      email: "old@example.com",
      role: "user",
      roleVersion: 1,
      toObject: () => ({ _id: userId, email: "old@example.com", role: "user", roleVersion: 1 }),
    };
    mockAuthenticatedUser(userDoc);
    redisStore.set(
      `email_change:${userId}`,
      JSON.stringify({
        userId,
        oldEmail: "old@example.com",
        newEmail: "new@example.com",
        otp: "654321",
        attempts: 4,
      })
    );

    const res = await request(app)
      .post("/api/users/verify-email-change")
      .set("Authorization", `Bearer ${userToken}`)
      .send({ otp: "111111" });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Too many invalid OTP attempts/i);
    expect(redisStore.has(`email_change:${userId}`)).toBe(false);
  });
});

