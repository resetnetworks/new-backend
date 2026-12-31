import request from "supertest";
import { jest } from "@jest/globals";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import app from "../../app.js";
import { User } from "../../models/User.js";
import { Artist } from "../../models/Artist.js";
import { Workspace } from "../../modules/workspace/workspace.model.js";
import { WorkspaceMember } from "../../modules/workspace/workspaceMember.model.js";
import { ArtistBalance } from "../../modules/artist-payout/models/ArtistBalance.js";
import { ArtistLedger } from "../../modules/artist-payout/models/ArtistLedger.js";
import { ArtistPayout } from "../../modules/artist-payout/models/ArtistPayout.js";
import { analyticsService } from "../../modules/analytics/application/analytics.service.js";

describe("Workspace Collaborator Access on Artist Dashboard Routes", () => {
  const ownerUserId = new mongoose.Types.ObjectId().toString();
  const collaboratorUserId = new mongoose.Types.ObjectId().toString();
  const artistId = new mongoose.Types.ObjectId().toString();
  const workspaceId = new mongoose.Types.ObjectId().toString();

  const secret = process.env.jwt_secret || "test_jwt_secret";

  const collaboratorToken = jwt.sign(
    { id: collaboratorUserId, role: "user", artistId: null, roleVersion: 1 },
    secret
  );

  let mockPermissions = { viewPayments: true, viewAnalytics: false };

  beforeEach(() => {
    mockPermissions = { viewPayments: true, viewAnalytics: false };

    jest.spyOn(User, "findById").mockImplementation((id) => ({
      select: jest.fn().mockImplementation(async () => {
        if (String(id) === collaboratorUserId) {
          return {
            _id: collaboratorUserId,
            role: "user",
            artistId: null,
            roleVersion: 1,
            toObject: () => ({
              _id: collaboratorUserId,
              role: "user",
              artistId: null,
              roleVersion: 1,
            }),
          };
        }
        return null;
      }),
    }));

    jest.spyOn(Workspace, "findById").mockImplementation(async (id) => {
      if (String(id) === workspaceId) {
        return {
          _id: workspaceId,
          ownerId: ownerUserId,
          artistId,
        };
      }
      return null;
    });

    jest.spyOn(WorkspaceMember, "findOne").mockImplementation(async ({ workspaceId: wsId, userId }) => {
      if (String(wsId) === workspaceId && String(userId) === collaboratorUserId) {
        return {
          workspaceId,
          userId: collaboratorUserId,
          role: "finance",
          permissions: mockPermissions,
        };
      }
      return null;
    });

    jest.spyOn(ArtistBalance, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        artistId,
        totalEarned: 100,
        availableBalance: 50,
        totalPaidOut: 50,
        currency: "USD",
      }),
    });

    jest.spyOn(ArtistLedger, "find").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        skip: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });

    jest.spyOn(ArtistPayout, "find").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      }),
    });

    jest.spyOn(Artist, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: artistId,
          isMonetizationComplete: true,
          monetizationSetupAt: new Date(),
        }),
      }),
    });

    jest.spyOn(analyticsService, "getArtistOverview").mockResolvedValue({
      totalStreams: 120,
      uniqueListeners: 45,
    });

    jest.spyOn(analyticsService, "getArtistTopSongs").mockResolvedValue([
      { songId: "song-1", title: "Track 1", plays: 80 },
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("collaborator with viewPayments permission can access v2 artist balance, ledger, and payouts", async () => {
    const [balanceRes, ledgerRes, payoutsRes] = await Promise.all([
      request(app)
        .get("/api/v2/artist/balance")
        .set("Authorization", `Bearer ${collaboratorToken}`)
        .set("x-workspace-id", workspaceId),
      request(app)
        .get("/api/v2/artist/ledger")
        .set("Authorization", `Bearer ${collaboratorToken}`)
        .set("x-workspace-id", workspaceId),
      request(app)
        .get("/api/v2/artist/payouts")
        .set("Authorization", `Bearer ${collaboratorToken}`)
        .set("x-workspace-id", workspaceId),
    ]);

    expect(balanceRes.status).toBe(200);
    expect(balanceRes.body.success).toBe(true);
    expect(balanceRes.body.balance.availableBalance).toBe(50);

    expect(ledgerRes.status).toBe(200);
    expect(ledgerRes.body.success).toBe(true);

    expect(payoutsRes.status).toBe(200);
    expect(payoutsRes.body.success).toBe(true);
  });

  test("collaborator with x-workspace-id can access monetization-setup-status", async () => {
    const res = await request(app)
      .get("/api/v2/monetize/artists/me/monetization-setup-status")
      .set("Authorization", `Bearer ${collaboratorToken}`)
      .set("x-workspace-id", workspaceId);

    expect(res.status).toBe(200);
    expect(res.body.isMonetizationComplete).toBe(true);
  });

  test("collaborator without viewPayments permission receives 403 on v2 artist balance", async () => {
    mockPermissions = { viewPayments: false, viewAnalytics: false };

    const res = await request(app)
      .get("/api/v2/artist/balance")
      .set("Authorization", `Bearer ${collaboratorToken}`)
      .set("x-workspace-id", workspaceId);

    expect(res.status).toBe(403);
    expect(res.body.message).toContain("Permission denied: viewPayments");
  });

  test("collaborator without x-workspace-id receives 403 on v2 artist balance", async () => {
    const res = await request(app)
      .get("/api/v2/artist/balance")
      .set("Authorization", `Bearer ${collaboratorToken}`);

    expect(res.status).toBe(403);
  });

  test("collaborator with viewAnalytics permission can access analytics overview and top-songs", async () => {
    mockPermissions = { viewPayments: false, viewAnalytics: true };

    const [overviewRes, topSongsRes] = await Promise.all([
      request(app)
        .get(`/api/v1/analytics/artist/overview?range=30d&artistId=${artistId}`)
        .set("Authorization", `Bearer ${collaboratorToken}`)
        .set("x-workspace-id", workspaceId),
      request(app)
        .get(`/api/v1/analytics/artist/top-songs?range=30d&limit=10&sortBy=plays&artistId=${artistId}`)
        .set("Authorization", `Bearer ${collaboratorToken}`)
        .set("x-workspace-id", workspaceId),
    ]);

    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.success).toBe(true);

    expect(topSongsRes.status).toBe(200);
    expect(topSongsRes.body.success).toBe(true);
  });

  test("collaborator without viewAnalytics permission receives 403 on analytics overview", async () => {
    mockPermissions = { viewPayments: false, viewAnalytics: false };

    const res = await request(app)
      .get(`/api/v1/analytics/artist/overview?range=30d&artistId=${artistId}`)
      .set("Authorization", `Bearer ${collaboratorToken}`)
      .set("x-workspace-id", workspaceId);

    expect(res.status).toBe(403);
    expect(res.body.message).toContain("Permission denied: viewAnalytics");
  });
});
