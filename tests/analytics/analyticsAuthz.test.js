import request from "supertest";
import { jest } from "@jest/globals";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import app from "../../app.js";
import { User } from "../../models/User.js";
import { Song } from "../../models/song.model.js";
import { analyticsService } from "../../modules/analytics/application/analytics.service.js";
import { analyticsRepository } from "../../modules/analytics/infrastructure/analytics.repository.js";
import { analyticsQueue } from "../../modules/analytics/infrastructure/analytics.queue.js";
import { analyticsWorker } from "../../modules/analytics/infrastructure/analytics.worker.js";

describe("Analytics Read Endpoints Authorization & Ownership", () => {
  const ownArtistId = new mongoose.Types.ObjectId().toString();
  const otherArtistId = new mongoose.Types.ObjectId().toString();
  const artistUserId = new mongoose.Types.ObjectId().toString();
  const adminUserId = new mongoose.Types.ObjectId().toString();
  const listenerUserId = new mongoose.Types.ObjectId().toString();
  const ownSongId = new mongoose.Types.ObjectId().toString();
  const otherSongId = new mongoose.Types.ObjectId().toString();

  const secret = process.env.jwt_secret || "test_jwt_secret";

  const artistToken = jwt.sign(
    { id: artistUserId, role: "artist", artistId: ownArtistId, roleVersion: 1 },
    secret
  );
  const adminToken = jwt.sign(
    { id: adminUserId, role: "admin", artistId: null, roleVersion: 1 },
    secret
  );
  const userToken = jwt.sign(
    { id: listenerUserId, role: "user", artistId: null, roleVersion: 1 },
    secret
  );

  beforeEach(() => {
    jest.spyOn(User, "findById").mockImplementation((id) => ({
      select: jest.fn().mockImplementation(async () => {
        if (String(id) === artistUserId) {
          return {
            _id: artistUserId,
            role: "artist",
            artistId: ownArtistId,
            roleVersion: 1,
            toObject: () => ({
              _id: artistUserId,
              role: "artist",
              artistId: ownArtistId,
              roleVersion: 1,
            }),
          };
        }
        if (String(id) === adminUserId) {
          return {
            _id: adminUserId,
            role: "admin",
            artistId: null,
            roleVersion: 1,
            toObject: () => ({
              _id: adminUserId,
              role: "admin",
              artistId: null,
              roleVersion: 1,
            }),
          };
        }
        if (String(id) === listenerUserId) {
          return {
            _id: listenerUserId,
            role: "user",
            artistId: null,
            roleVersion: 1,
            toObject: () => ({
              _id: listenerUserId,
              role: "user",
              artistId: null,
              roleVersion: 1,
            }),
          };
        }
        return null;
      }),
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await analyticsQueue.close();
    await analyticsWorker.close();
  });

  describe("GET /api/v1/analytics/funnel/:artistId", () => {
    test("returns 401 when unauthenticated", async () => {
      const res1 = await request(app).get(`/api/v1/analytics/funnel/${ownArtistId}`);
      const res2 = await request(app).get("/api/v1/analytics/funnel/all");

      expect(res1.status).toBe(401);
      expect(res1.body.success).toBe(false);
      expect(res2.status).toBe(401);
      expect(res2.body.success).toBe(false);
    });

    test("returns 403 for regular user role", async () => {
      const funnelSpy = jest.spyOn(analyticsService, "getFunnelMetrics");
      const res = await request(app)
        .get(`/api/v1/analytics/funnel/${ownArtistId}`)
        .set("Authorization", `Bearer ${userToken}`);

      expect(res.status).toBe(403);
      expect(funnelSpy).not.toHaveBeenCalled();
    });

    test("returns 403 when an artist queries another artistId or platform-wide keywords", async () => {
      const funnelSpy = jest.spyOn(analyticsService, "getFunnelMetrics");

      const otherRes = await request(app)
        .get(`/api/v1/analytics/funnel/${otherArtistId}`)
        .set("Authorization", `Bearer ${artistToken}`);
      expect(otherRes.status).toBe(403);

      for (const keyword of ["all", "platform", "total"]) {
        const kwRes = await request(app)
          .get(`/api/v1/analytics/funnel/${keyword}`)
          .set("Authorization", `Bearer ${artistToken}`);
        expect(kwRes.status).toBe(403);
      }

      expect(funnelSpy).not.toHaveBeenCalled();
    });

    test("returns 200 when an artist queries their own artistId", async () => {
      const funnelSpy = jest
        .spyOn(analyticsService, "getFunnelMetrics")
        .mockResolvedValue({ clicks: 10, paymentCompleted: 2 });

      const res = await request(app)
        .get(`/api/v1/analytics/funnel/${ownArtistId}`)
        .set("Authorization", `Bearer ${artistToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(funnelSpy).toHaveBeenCalledWith(
        expect.objectContaining({ artistId: ownArtistId })
      );
    });

    test("allows admin to query any artistId, platform totals, and rejects invalid IDs", async () => {
      const funnelSpy = jest
        .spyOn(analyticsService, "getFunnelMetrics")
        .mockResolvedValue({ clicks: 50, paymentCompleted: 12 });

      const artistRes = await request(app)
        .get(`/api/v1/analytics/funnel/${otherArtistId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(artistRes.status).toBe(200);
      expect(funnelSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ artistId: otherArtistId })
      );

      const allRes = await request(app)
        .get("/api/v1/analytics/funnel/all")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(allRes.status).toBe(200);
      expect(funnelSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ artistId: null })
      );

      const badRes = await request(app)
        .get("/api/v1/analytics/funnel/not-an-object-id")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(badRes.status).toBe(400);
    });
  });

  describe("GET /api/v1/analytics/journey/:funnelId", () => {
    test("restricts funnel journey inspection to authenticated admins", async () => {
      const eventsSpy = jest
        .spyOn(analyticsRepository, "getEventsByFunnelId")
        .mockResolvedValue([]);
      const attemptSpy = jest
        .spyOn(analyticsRepository, "findCheckoutAttemptByFunnelId")
        .mockResolvedValue(null);

      const unauth = await request(app).get("/api/v1/analytics/journey/funnel-1");
      expect(unauth.status).toBe(401);

      const listener = await request(app)
        .get("/api/v1/analytics/journey/funnel-1")
        .set("Authorization", `Bearer ${userToken}`);
      expect(listener.status).toBe(403);

      const artist = await request(app)
        .get("/api/v1/analytics/journey/funnel-1")
        .set("Authorization", `Bearer ${artistToken}`);
      expect(artist.status).toBe(403);

      expect(eventsSpy).not.toHaveBeenCalled();

      const admin = await request(app)
        .get("/api/v1/analytics/journey/funnel-1")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(admin.status).toBe(200);
      expect(eventsSpy).toHaveBeenCalledWith("funnel-1");
      expect(attemptSpy).toHaveBeenCalledWith("funnel-1");
    });
  });

  describe("GET /api/v1/analytics/artists/:artistId/stats", () => {
    test("blocks listeners and cross-artist reads while allowing own artist or admin", async () => {
      const statsSpy = jest
        .spyOn(analyticsService, "getArtistStats")
        .mockResolvedValue([]);

      const listener = await request(app)
        .get(`/api/v1/analytics/artists/${ownArtistId}/stats`)
        .set("Authorization", `Bearer ${userToken}`);
      expect(listener.status).toBe(403);

      const crossArtist = await request(app)
        .get(`/api/v1/analytics/artists/${otherArtistId}/stats`)
        .set("Authorization", `Bearer ${artistToken}`);
      expect(crossArtist.status).toBe(403);
      expect(statsSpy).not.toHaveBeenCalled();

      const own = await request(app)
        .get(`/api/v1/analytics/artists/${ownArtistId}/stats`)
        .set("Authorization", `Bearer ${artistToken}`);
      expect(own.status).toBe(200);

      const admin = await request(app)
        .get(`/api/v1/analytics/artists/${otherArtistId}/stats`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(admin.status).toBe(200);
      expect(statsSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("GET /api/v1/analytics/songs/:songId/stats", () => {
    test("verifies song ownership for artists while allowing admin", async () => {
      const songStatsSpy = jest
        .spyOn(analyticsService, "getSongStats")
        .mockResolvedValue([]);

      jest.spyOn(Song, "findById").mockImplementation((id) => ({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockImplementation(async () => {
            if (String(id) === ownSongId) return { _id: ownSongId, artist: ownArtistId };
            if (String(id) === otherSongId) return { _id: otherSongId, artist: otherArtistId };
            return null;
          }),
        }),
      }));

      const listener = await request(app)
        .get(`/api/v1/analytics/songs/${ownSongId}/stats`)
        .set("Authorization", `Bearer ${userToken}`);
      expect(listener.status).toBe(403);

      const crossArtist = await request(app)
        .get(`/api/v1/analytics/songs/${otherSongId}/stats`)
        .set("Authorization", `Bearer ${artistToken}`);
      expect(crossArtist.status).toBe(403);
      expect(songStatsSpy).not.toHaveBeenCalled();

      const ownSong = await request(app)
        .get(`/api/v1/analytics/songs/${ownSongId}/stats`)
        .set("Authorization", `Bearer ${artistToken}`);
      expect(ownSong.status).toBe(200);

      const admin = await request(app)
        .get(`/api/v1/analytics/songs/${otherSongId}/stats`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(admin.status).toBe(200);
      expect(songStatsSpy).toHaveBeenCalledTimes(2);
    });
  });
});

