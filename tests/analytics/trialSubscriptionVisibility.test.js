import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { eventRouter } from "../../modules/analytics/application/event-router.js";
import { eventDispatcher } from "../../modules/analytics/application/eventDispatcher.js";
import { analyticsService } from "../../modules/analytics/application/analytics.service.js";
import { EVENT_TYPES } from "../../modules/analytics/domain/event.types.js";
import { ANALYTICS_EVENTS } from "../../modules/analytics/domain/analytics.constants.js";
import { ArtistDailyStats } from "../../modules/analytics/domain/models/ArtistDailyStats.js";
import { walletSubscriptionService } from "../../modules/wallet/services/walletSubscription.service.js";
import { Subscription } from "../../models/Subscription.js";
import { Transaction } from "../../models/Transaction.js";
import { Artist } from "../../models/Artist.js";
import { User } from "../../models/User.js";
import {
  getUserSubscriptions,
  cancelArtistSubscription,
} from "../../controllers/userDashboardController.js";
import { myProfile } from "../../controllers/userControllers.js";
import { getSubscriberCount } from "../../controllers/adminDashboardController.js";

const createMockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe("Trial Subscription Analytics & Profile Visibility", () => {
  let replSet;
  const origTrialDays = process.env.DEFAULT_TRIAL_PERIOD_DAYS;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    });
    await mongoose.connect(replSet.getUri(), {
      dbName: "trial_visibility_test",
    });

    await Subscription.syncIndexes();
    await Transaction.syncIndexes();
    await Artist.syncIndexes();
    await User.syncIndexes();
  }, 60000);

  afterAll(async () => {
    if (origTrialDays === undefined) {
      delete process.env.DEFAULT_TRIAL_PERIOD_DAYS;
    } else {
      process.env.DEFAULT_TRIAL_PERIOD_DAYS = origTrialDays;
    }
    await mongoose.disconnect();
    if (replSet) {
      await replSet.stop();
    }
  }, 30000);

  beforeEach(async () => {
    jest.restoreAllMocks();
    process.env.DEFAULT_TRIAL_PERIOD_DAYS = "14";
    await ArtistDailyStats.collection.deleteMany({});
    await Subscription.collection.deleteMany({});
    await Transaction.collection.deleteMany({});
    await Artist.collection.deleteMany({});
    await User.collection.deleteMany({});
  });

  describe("Event router subscription single-count guarantee", () => {
    test("increments subscriptionsStarted only on SUBSCRIPTION_STARTED, not twice with SUBSCRIPTION_ACTIVATED", async () => {
      const artistId = new mongoose.Types.ObjectId().toString();
      const userId = new mongoose.Types.ObjectId().toString();

      await eventRouter.route({
        eventName: EVENT_TYPES.SUBSCRIPTION_STARTED,
        userId,
        artistId,
        occurredAt: new Date("2026-12-17T10:00:00Z"),
      });

      await eventRouter.route({
        eventName: ANALYTICS_EVENTS.SUBSCRIPTION_ACTIVATED,
        userId,
        artistId,
        occurredAt: new Date("2026-12-17T10:00:00Z"),
      });

      const stats = await ArtistDailyStats.findOne({
        artistId,
        date: "2026-12-17",
      }).lean();
      expect(stats.subscriptionsStarted).toBe(1);
    });
  });

  describe("Wallet trial analytics dispatch", () => {
    test("wallet free trial emits SUBSCRIPTION_STARTED, completePaymentFunnel, and recordSubscriptionActivated", async () => {
      const userId = new mongoose.Types.ObjectId();
      const artistId = new mongoose.Types.ObjectId();
      const funnelId = "funnel-wallet-trial-1";

      await Artist.create({
        _id: artistId,
        createdBy: new mongoose.Types.ObjectId(),
        name: "Trial Artist",
        slug: `trial-artist-${artistId.toString()}`,
      });

      const publishSpy = jest
        .spyOn(eventDispatcher, "publish")
        .mockResolvedValue({ success: true });
      const completeFunnelSpy = jest
        .spyOn(analyticsService, "completePaymentFunnel")
        .mockResolvedValue();
      const activatedSpy = jest
        .spyOn(analyticsService, "recordSubscriptionActivated")
        .mockResolvedValue();

      const result = await walletSubscriptionService.subscribeWithWallet({
        userId,
        artistId,
        cycle: "1m",
        currency: "INR",
        funnelId,
      });

      expect(result.success).toBe(true);
      expect(result.isTrial).toBe(true);

      const sub = await Subscription.findOne({ userId, artistId }).lean();
      expect(sub.status).toBe("trialing");

      expect(publishSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: EVENT_TYPES.SUBSCRIPTION_STARTED,
          userId,
          artistId,
          funnelId,
          properties: expect.objectContaining({
            gateway: "wallet",
            isTrial: true,
            amount: 0,
          }),
        })
      );
      expect(completeFunnelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          funnelId,
          userId,
          artistId,
          gateway: "wallet",
          amount: 0,
        })
      );
      expect(activatedSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          funnelId,
          userId,
          artistId,
          cycle: "1m",
        })
      );
    });
  });

  describe("Profile, dashboard, subscriber count, and cancellation recognize trialing subscriptions", () => {
    test("getUserSubscriptions, myProfile, getSubscriberCount, and cancelArtistSubscription include trialing status", async () => {
      const userId = new mongoose.Types.ObjectId();
      const artistId = new mongoose.Types.ObjectId();
      const expiredArtistId = new mongoose.Types.ObjectId();

      await User.create({
        _id: userId,
        name: "Listener User",
        email: `listener-${userId.toString()}@test.com`,
        password: "hashedpassword123",
      });

      await Artist.create({
        _id: artistId,
        createdBy: new mongoose.Types.ObjectId(),
        name: "Ambient Star",
        slug: `ambient-star-${artistId.toString()}`,
      });

      const futureDate = new Date(Date.now() + 14 * 86400 * 1000);
      const pastDate = new Date(Date.now() - 86400 * 1000);

      await Subscription.create({
        userId,
        artistId,
        cycle: "1m",
        status: "trialing",
        isTrial: true,
        isTrialUsed: true,
        validUntil: futureDate,
        gateway: "wallet",
        externalSubscriptionId: "sub_wlt_trial_1",
      });

      // Expired trial should NOT appear as subscribed
      await Subscription.create({
        userId,
        artistId: expiredArtistId,
        cycle: "1m",
        status: "trialing",
        isTrial: true,
        isTrialUsed: true,
        validUntil: pastDate,
        gateway: "wallet",
        externalSubscriptionId: "sub_wlt_trial_expired",
      });

      // 1. User Dashboard subscriptions (used by Artist profile / Purchases page)
      const subRes = createMockRes();
      await getUserSubscriptions({ user: { _id: userId } }, subRes);
      expect(subRes.status).toHaveBeenCalledWith(200);
      const subPayload = subRes.json.mock.calls[0][0];
      expect(subPayload.subscriptions).toHaveLength(1);
      expect(subPayload.subscriptions[0].status).toBe("trialing");
      expect(String(subPayload.subscriptions[0].artist._id)).toBe(String(artistId));

      // 2. myProfile subscribedArtists
      const profileRes = createMockRes();
      await myProfile({ user: { _id: userId } }, profileRes);
      expect(profileRes.status).toHaveBeenCalledWith(200);
      const profilePayload = profileRes.json.mock.calls[0][0];
      expect(profilePayload.subscribedArtists.map(String)).toEqual([String(artistId)]);

      // 3. Artist active subscriber count
      const countRes = createMockRes();
      await getSubscriberCount({ params: { artistId: artistId.toString() } }, countRes);
      expect(countRes.status).toHaveBeenCalledWith(200);
      expect(countRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          activeSubscribers: 1,
        })
      );

      // 4. Cancelling while trialing works
      const cancelRes = createMockRes();
      await cancelArtistSubscription(
        { user: { _id: userId }, params: { artistId: artistId.toString() } },
        cancelRes
      );
      expect(cancelRes.status).toHaveBeenCalledWith(200);
      const updated = await Subscription.findOne({ userId, artistId }).lean();
      expect(updated.status).toBe("cancelled");
    });
  });
});

