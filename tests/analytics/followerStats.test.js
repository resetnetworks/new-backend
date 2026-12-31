import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { analyticsRepository } from "../../modules/analytics/infrastructure/analytics.repository.js";
import { analyticsService } from "../../modules/analytics/application/analytics.service.js";
import { analyticsController } from "../../modules/analytics/interfaces/analytics.controller.js";
import { eventDispatcher } from "../../modules/analytics/application/eventDispatcher.js";
import { EVENT_TYPES } from "../../modules/analytics/domain/event.types.js";
import { ArtistDailyStats } from "../../modules/analytics/domain/models/ArtistDailyStats.js";
import { SongDailyStats } from "../../modules/analytics/domain/models/SongDailyStats.js";
import { Artist } from "../../modules/artist/models/artist.model.js";
import { FavoriteArtist } from "../../models/FavoriteArtist.js";
import {
  addFavoriteArtistService,
  removeFavoriteArtistService,
} from "../../services/favoriteArtistService.js";

const createMockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe("Follower & Like Count Non-Negative Guarantees", () => {
  let replSet;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    });
    await mongoose.connect(replSet.getUri(), {
      dbName: "analytics_follower_stats_test",
    });

    await ArtistDailyStats.syncIndexes();
    await SongDailyStats.syncIndexes();
    await FavoriteArtist.syncIndexes();
    await Artist.syncIndexes();
  }, 60000);

  afterAll(async () => {
    await mongoose.disconnect();
    if (replSet) {
      await replSet.stop();
    }
  }, 30000);

  beforeEach(async () => {
    jest.restoreAllMocks();
    await ArtistDailyStats.collection.deleteMany({});
    await SongDailyStats.collection.deleteMany({});
    await FavoriteArtist.collection.deleteMany({});
    await Artist.collection.deleteMany({});
  });

  describe("Daily stats atomic non-negative clamping", () => {
    test("unfollowing on a day with no prior stats inserts followers: 0 instead of -1", async () => {
      const artistId = new mongoose.Types.ObjectId();

      const doc = await analyticsRepository.updateArtistDailyStats({
        artistId,
        dateStr: "2026-12-17",
        increments: { followers: -1 },
      });

      expect(doc.followers).toBe(0);

      const persisted = await ArtistDailyStats.findOne({
        artistId,
        date: "2026-12-17",
      }).lean();
      expect(persisted.followers).toBe(0);
    });

    test("unfollowing on a subsequent day keeps both daily buckets and net overview >= 0", async () => {
      const artistId = new mongoose.Types.ObjectId();
      await Artist.create({
        _id: artistId,
        createdBy: new mongoose.Types.ObjectId(),
        name: "Test Artist",
        slug: `test-artist-${artistId.toString()}`,
        followerCount: 0,
      });

      await analyticsRepository.updateArtistDailyStats({
        artistId,
        dateStr: "2026-12-16",
        increments: { followers: 1 },
      });

      await analyticsRepository.updateArtistDailyStats({
        artistId,
        dateStr: "2026-12-17",
        increments: { followers: -1 },
      });

      const day1 = await ArtistDailyStats.findOne({ artistId, date: "2026-12-16" }).lean();
      const day2 = await ArtistDailyStats.findOne({ artistId, date: "2026-12-17" }).lean();
      expect(day1.followers).toBe(1);
      expect(day2.followers).toBe(0);

      const overview = await analyticsService.getArtistOverview(
        artistId.toString(),
        { startDate: "2026-12-16", endDate: "2026-12-17" }
      );
      expect(overview.audience.newFollowers).toBe(1);
      expect(overview.artist.currentFollowers).toBe(0);
    });

    test("concurrent unfollow decrements clamp at 0 and never go negative", async () => {
      const artistId = new mongoose.Types.ObjectId();
      const dateStr = "2026-12-17";

      await analyticsRepository.updateArtistDailyStats({
        artistId,
        dateStr,
        increments: { followers: 2 },
      });

      await Promise.all(
        Array.from({ length: 6 }, () =>
          analyticsRepository.updateArtistDailyStats({
            artistId,
            dateStr,
            increments: { followers: -1 },
          })
        )
      );

      const doc = await ArtistDailyStats.findOne({ artistId, date: dateStr }).lean();
      expect(doc.followers).toBe(0);
    });

    test("unliking a song when likes are 0 clamps at 0 and tracks uniqueListenersCount", async () => {
      const songId = new mongoose.Types.ObjectId();
      const artistId = new mongoose.Types.ObjectId();

      const doc = await analyticsRepository.updateSongDailyStats({
        songId,
        artistId,
        dateStr: "2026-12-17",
        listenerId: "user-123",
        increments: { likes: -1 },
      });

      expect(doc.likes).toBe(0);
      expect(doc.uniqueListeners).toEqual(["user-123"]);
      expect(doc.uniqueListenersCount).toBe(1);
    });
  });

  describe("Schema min: 0 constraints", () => {
    test("rejects negative followers/likes/followerCount at Mongoose validation level", async () => {
      await expect(
        ArtistDailyStats.create({
          artistId: new mongoose.Types.ObjectId(),
          date: "2026-12-17",
          followers: -1,
        })
      ).rejects.toThrow();

      await expect(
        SongDailyStats.create({
          songId: new mongoose.Types.ObjectId(),
          date: "2026-12-17",
          likes: -1,
        })
      ).rejects.toThrow();

      await expect(
        Artist.create({
          createdBy: new mongoose.Types.ObjectId(),
          name: "Invalid Artist",
          slug: `invalid-artist-${Date.now()}`,
          followerCount: -1,
        })
      ).rejects.toThrow();
    });
  });

  describe("FavoriteArtist service followerCount integrity", () => {
    test("follow/unfollow keeps Artist.followerCount accurate under duplicates and concurrency", async () => {
      const publishSpy = jest.spyOn(eventDispatcher, "publish").mockResolvedValue({ success: true });
      const userId = new mongoose.Types.ObjectId();
      const artistId = new mongoose.Types.ObjectId();

      await Artist.create({
        _id: artistId,
        createdBy: new mongoose.Types.ObjectId(),
        name: "Indie Artist",
        slug: `indie-artist-${artistId.toString()}`,
      });

      // Concurrent duplicate follow clicks from same user must only count +1 once
      await Promise.all([
        addFavoriteArtistService({ userId, artistId }),
        addFavoriteArtistService({ userId, artistId }),
        addFavoriteArtistService({ userId, artistId }),
      ]);

      let artist = await Artist.findById(artistId).lean();
      expect(artist.followerCount).toBe(1);
      expect(publishSpy).toHaveBeenCalledTimes(1);
      expect(publishSpy).toHaveBeenCalledWith({
        eventName: EVENT_TYPES.ARTIST_FOLLOWED,
        userId,
        artistId,
      });

      // Concurrent unfollow requests must only decrement once to 0
      await Promise.all([
        removeFavoriteArtistService({ userId, artistId }),
        removeFavoriteArtistService({ userId, artistId }),
      ]);

      artist = await Artist.findById(artistId).lean();
      expect(artist.followerCount).toBe(0);
      expect(publishSpy).toHaveBeenCalledTimes(2);
      expect(publishSpy).toHaveBeenLastCalledWith({
        eventName: EVENT_TYPES.ARTIST_UNFOLLOWED,
        userId,
        artistId,
      });
    });

    test("unfollowing a historical follow with followerCount already 0 never drives followerCount negative", async () => {
      const publishSpy = jest.spyOn(eventDispatcher, "publish").mockResolvedValue({ success: true });
      const userId = new mongoose.Types.ObjectId();
      const artistId = new mongoose.Types.ObjectId();

      await Artist.create({
        _id: artistId,
        createdBy: new mongoose.Types.ObjectId(),
        name: "Legacy Artist",
        slug: `legacy-artist-${artistId.toString()}`,
        followerCount: 0,
      });

      await FavoriteArtist.create({ user: userId, artist: artistId });

      const deleted = await removeFavoriteArtistService({ userId, artistId });
      expect(deleted).not.toBeNull();

      const artist = await Artist.findById(artistId).lean();
      expect(artist.followerCount).toBe(0);
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("Public analytics ingestion rejects spoofed server-authoritative events", () => {
    test("ingestEvents rejects single artist_unfollowed with 403 and does not dispatch", async () => {
      const batchSpy = jest.spyOn(eventDispatcher, "publishBatch").mockResolvedValue([]);
      const req = {
        headers: {},
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          eventId: "spoof-1",
          eventName: EVENT_TYPES.ARTIST_UNFOLLOWED,
          artistId: new mongoose.Types.ObjectId().toString(),
          anonymousId: "anon-spoof",
        },
      };
      const res = createMockRes();

      await analyticsController.ingestEvents(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          accepted: 0,
          rejected: 1,
        })
      );
      expect(batchSpy).not.toHaveBeenCalled();
    });

    test("ingestEvents filters server-authoritative events out of mixed batches", async () => {
      const batchSpy = jest
        .spyOn(eventDispatcher, "publishBatch")
        .mockImplementation(async (events) =>
          events.map((e) => ({ success: true, eventId: e.eventId }))
        );

      const req = {
        headers: {},
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          events: [
            {
              eventId: "valid-1",
              eventName: EVENT_TYPES.LANDING_PAGE_VIEWED,
              anonymousId: "anon-ok",
            },
            {
              eventId: "spoof-2",
              eventName: EVENT_TYPES.ARTIST_UNFOLLOWED,
              artistId: new mongoose.Types.ObjectId().toString(),
              anonymousId: "anon-spoof",
            },
          ],
        },
      };
      const res = createMockRes();

      await analyticsController.ingestEvents(req, res);

      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0][0]).toHaveLength(1);
      expect(batchSpy.mock.calls[0][0][0].eventName).toBe(EVENT_TYPES.LANDING_PAGE_VIEWED);
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          accepted: 1,
          rejected: 1,
        })
      );
    });

    test("trackClientEvent rejects server-authoritative event with 403", async () => {
      const trackSpy = jest.spyOn(analyticsService, "trackEvent").mockResolvedValue({});
      const req = {
        body: {
          eventType: EVENT_TYPES.SONG_UNLIKED,
          artistId: new mongoose.Types.ObjectId().toString(),
        },
      };
      const res = createMockRes();

      await analyticsController.trackClientEvent(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(trackSpy).not.toHaveBeenCalled();
    });
  });
});

