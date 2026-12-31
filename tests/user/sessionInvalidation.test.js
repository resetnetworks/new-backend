import { jest } from "@jest/globals";
import request from "supertest";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import mongoose from "mongoose";
import app from "../../app.js";
import { User } from "../../models/User.js";
import { analyticsQueue } from "../../modules/analytics/infrastructure/analytics.queue.js";
import { analyticsWorker } from "../../modules/analytics/infrastructure/analytics.worker.js";

describe("Password Change & Session Invalidation (/api/users/change-password & /api/users/refresh-session)", () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const secret = process.env.jwt_secret || "test_jwt_secret";

  const oldToken = jwt.sign(
    { id: userId, role: "user", artistId: null, roleVersion: 1 },
    secret
  );

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await analyticsQueue.close();
    await analyticsWorker.close();
  });

  test("POST /api/users/change-password rejects unauthenticated requests with 401", async () => {
    const res = await request(app).post("/api/users/change-password").send({
      currentPassword: "OldPassword1!",
      newPassword: "NewPassword1!",
      confirmNewPassword: "NewPassword1!",
    });

    expect(res.status).toBe(401);
  });

  test("changePassword bumps roleVersion and invalidates existing JWTs on protected routes & refresh-session", async () => {
    const hashedOldPassword = await bcrypt.hash("OldPassword1!", 10);
    const saveMock = jest.fn().mockResolvedValue(true);

    const userDoc = {
      _id: userId,
      email: "user@example.com",
      role: "user",
      roleVersion: 1,
      password: hashedOldPassword,
      save: saveMock,
      toObject: () => ({
        _id: userId,
        email: "user@example.com",
        role: "user",
        roleVersion: userDoc.roleVersion,
      }),
    };

    jest.spyOn(User, "findById").mockImplementation((id) => {
      const matched = String(id) === userId ? userDoc : null;
      return {
        select: jest.fn().mockResolvedValue(matched),
        then: (resolve, reject) => Promise.resolve(matched).then(resolve, reject),
      };
    });

    // 1. Change password using valid session token
    const changeRes = await request(app)
      .post("/api/users/change-password")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({
        currentPassword: "OldPassword1!",
        newPassword: "NewPassword1!",
        confirmNewPassword: "NewPassword1!",
      });

    expect(changeRes.status).toBe(200);
    expect(userDoc.roleVersion).toBe(2);
    expect(saveMock).toHaveBeenCalledTimes(1);

    // 2. Old JWT (roleVersion: 1) must be rejected on protected routes
    const meRes = await request(app)
      .get("/api/users/me")
      .set("Authorization", `Bearer ${oldToken}`);

    expect(meRes.status).toBe(401);
    expect(meRes.body.code).toBe("ROLE_CHANGED");

    // 3. Old JWT must also be rejected on refresh-session
    const refreshRes = await request(app)
      .post("/api/users/refresh-session")
      .set("Authorization", `Bearer ${oldToken}`);

    expect(refreshRes.status).toBe(401);
    expect(refreshRes.body.code).toBe("ROLE_CHANGED");
  });
});

