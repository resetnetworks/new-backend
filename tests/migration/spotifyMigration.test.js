import { jest } from "@jest/globals";
import axios from "axios";
import mongoose from "mongoose";
import {
  parseSpotifyResource,
  getSpotifyAccessToken,
  clearSpotifyTokenCache,
  spotifyGet,
  scrapeArtistPage,
  scrapeAlbumPage,
} from "../../modules/migration/adapters/spotify/spotifyClient.js";
import {
  parseSpotifyReleaseDate,
  normalizeSpotifyData,
} from "../../modules/migration/adapters/spotify/spotifyNormalizer.js";
import { publishAlbumToProduction } from "../../modules/migration/services/migration.service.js";
import { migrationAlbumRepository } from "../../modules/migration/repositories/migrationAlbum.repository.js";
import { migrationArtistRepository } from "../../modules/migration/repositories/migrationArtist.repository.js";
import { migrationTrackRepository } from "../../modules/migration/repositories/migrationTrack.repository.js";

describe("Spotify Migration Integration - Unit & Guardrail Tests", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.SPOTIFY_CLIENT_ID = "test-client-id";
    process.env.SPOTIFY_CLIENT_SECRET = "test-client-secret";
    delete process.env.MOCK_MIGRATION;
    clearSpotifyTokenCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    clearSpotifyTokenCache();
  });

  describe("1. parseSpotifyResource", () => {
    test("parses standard, localized, and URI artist/album identifiers", () => {
      expect(
        parseSpotifyResource("https://open.spotify.com/artist/12345abc?si=xyz", "artist")
      ).toEqual({ type: "artist", id: "12345abc" });

      expect(
        parseSpotifyResource("https://open.spotify.com/intl-fr/album/999zzz/", "album")
      ).toEqual({ type: "album", id: "999zzz" });

      expect(parseSpotifyResource("spotify:artist:abc123", "artist")).toEqual({
        type: "artist",
        id: "abc123",
      });
    });

    test("throws non-retryable 400 error for invalid URLs or mismatched resource types", () => {
      expect(() =>
        parseSpotifyResource("https://open.spotify.com/album/abc123", "artist")
      ).toThrow(/Expected Spotify artist URL/);

      try {
        parseSpotifyResource("https://example.com/artist/123", "artist");
      } catch (err) {
        expect(err.statusCode).toBe(400);
        expect(err.isRetryable).toBe(false);
      }
    });
  });

  describe("2. OAuth2 Token Lifecycle & HTTP Resilience", () => {
    test("deduplicates concurrent token fetches and reuses cached token", async () => {
      const postSpy = jest.spyOn(axios, "post").mockResolvedValue({
        data: { access_token: "tok_123", expires_in: 3600 },
      });

      const [t1, t2, t3] = await Promise.all([
        getSpotifyAccessToken(),
        getSpotifyAccessToken(),
        getSpotifyAccessToken(),
      ]);

      expect(t1).toBe("tok_123");
      expect(t2).toBe("tok_123");
      expect(t3).toBe("tok_123");
      expect(postSpy).toHaveBeenCalledTimes(1);

      const t4 = await getSpotifyAccessToken();
      expect(t4).toBe("tok_123");
      expect(postSpy).toHaveBeenCalledTimes(1);
    });

    test("refreshes token once on 401 and retries request", async () => {
      const postSpy = jest
        .spyOn(axios, "post")
        .mockResolvedValueOnce({ data: { access_token: "stale_tok", expires_in: 3600 } })
        .mockResolvedValueOnce({ data: { access_token: "fresh_tok", expires_in: 3600 } });

      const getSpy = jest
        .spyOn(axios, "get")
        .mockRejectedValueOnce({ response: { status: 401 } })
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await spotifyGet("/artists/abc");
      expect(result).toEqual({ ok: true });
      expect(postSpy).toHaveBeenCalledTimes(2);
      expect(getSpy).toHaveBeenCalledTimes(2);
    });

    test("retries on 429 honoring Retry-After header", async () => {
      jest.spyOn(axios, "post").mockResolvedValue({
        data: { access_token: "tok_429", expires_in: 3600 },
      });

      const getSpy = jest
        .spyOn(axios, "get")
        .mockRejectedValueOnce({
          response: { status: 429, headers: { "retry-after": "0.01" } },
        })
        .mockResolvedValueOnce({ data: { recovered: true } });

      const result = await spotifyGet("/artists/abc", {}, { baseDelayMs: 10 });
      expect(result).toEqual({ recovered: true });
      expect(getSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("3. Paginated Discography & Tracklist Hydration", () => {
    test("collects all paginated artist albums and >50 album tracks", async () => {
      jest.spyOn(axios, "post").mockResolvedValue({
        data: { access_token: "tok_page", expires_in: 3600 },
      });

      const getSpy = jest.spyOn(axios, "get").mockImplementation(async (url) => {
        if (url.endsWith("/artists/art1")) {
          return {
            data: {
              id: "art1",
              name: "Test Artist",
              genres: ["synthwave"],
              images: [{ url: "https://i.scdn.co/artist.jpg" }],
            },
          };
        }
        if (url.endsWith("/artists/art1/albums")) {
          return {
            data: {
              items: [{ id: "alb1", external_urls: { spotify: "https://open.spotify.com/album/alb1" } }],
              next: "https://api.spotify.com/v1/artists/art1/albums?offset=50",
            },
          };
        }
        if (url.includes("offset=50") && url.includes("/albums")) {
          return {
            data: {
              items: [{ id: "alb2", external_urls: { spotify: "https://open.spotify.com/album/alb2" } }],
              next: null,
            },
          };
        }
        if (url.endsWith("/albums/alb1")) {
          return {
            data: {
              id: "alb1",
              name: "Big Album",
              release_date: "2024-05",
              release_date_precision: "month",
              images: [{ url: "https://i.scdn.co/alb1.jpg" }],
              tracks: {
                items: [{ name: "Track 1", track_number: 1, disc_number: 1, duration_ms: 180000 }],
                next: "https://api.spotify.com/v1/albums/alb1/tracks?offset=1",
              },
            },
          };
        }
        if (url.includes("/albums/alb1/tracks")) {
          return {
            data: {
              items: [{ name: "Track 2", track_number: 2, disc_number: 1, duration_ms: 200000 }],
              next: null,
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const artist = await scrapeArtistPage("https://open.spotify.com/artist/art1");
      expect(artist.genres).toEqual(["synthwave"]);
      expect(artist.albumUrls).toEqual([
        "https://open.spotify.com/album/alb1",
        "https://open.spotify.com/album/alb2",
      ]);

      const album = await scrapeAlbumPage("https://open.spotify.com/album/alb1");
      expect(album.tracks).toHaveLength(2);
      expect(album.tracks[1].title).toBe("Track 2");
      expect(getSpy).toHaveBeenCalled();
    });

    test("supports MOCK_MIGRATION=true without network calls", async () => {
      process.env.MOCK_MIGRATION = "true";
      const artist = await scrapeArtistPage("https://open.spotify.com/artist/mock");
      const album = await scrapeAlbumPage("https://open.spotify.com/album/mock-album");

      expect(artist.albumUrls.length).toBeGreaterThan(0);
      expect(album.tracks.length).toBeGreaterThan(0);
    });
  });

  describe("4. Normalizer Edge Cases", () => {
    test("parses YYYY, YYYY-MM, and YYYY-MM-DD release dates accurately", () => {
      expect(parseSpotifyReleaseDate("2020", "year")?.toISOString()).toBe(
        "2020-01-01T00:00:00.000Z"
      );
      expect(parseSpotifyReleaseDate("2022-07", "month")?.toISOString()).toBe(
        "2022-07-01T00:00:00.000Z"
      );
      expect(parseSpotifyReleaseDate("2025-11-19", "day")?.toISOString()).toBe(
        "2025-11-19T00:00:00.000Z"
      );
      expect(parseSpotifyReleaseDate(null)).toBeNull();
    });

    test("normalizes multi-disc tracks, durationMs, ISRC credits, and MISSING audioStatus", () => {
      const jobId = new mongoose.Types.ObjectId().toString();
      const result = normalizeSpotifyData(
        {
          artist: { name: "Artist A", genres: ["indie"], image: "https://img/a.jpg" },
          albums: [
            {
              title: "Double LP",
              releaseDate: "2023",
              releaseDatePrecision: "year",
              coverImage: "https://img/cover.jpg",
              label: "Reset Records",
              tracks: [
                { title: "Disc 2 Track 1", discNumber: 2, trackNumber: 1, durationMs: 120400, isrc: "USRC1" },
                { title: "Disc 1 Track 1", discNumber: 1, trackNumber: 1, durationMs: 90600, isrc: "USRC2" },
              ],
            },
          ],
        },
        jobId
      );

      expect(result.artist.genres).toEqual(["indie"]);
      expect(result.albums[0].description).toBe("Released by Reset Records");
      expect(result.albums[0].tracks.map((t) => t.title)).toEqual([
        "Disc 1 Track 1",
        "Disc 2 Track 1",
      ]);
      expect(result.albums[0].tracks[0].duration).toBe(91);
      expect(result.albums[0].tracks[0].credits).toBe("ISRC: USRC2");
      expect(result.albums[0].tracks[0].audioStatus).toBe("MISSING");
    });
  });

  describe("5. Draft Publishing Guardrails", () => {
    test("blocks publishing when tracks are missing audio files", async () => {
      const albumId = new mongoose.Types.ObjectId().toString();
      const artistId = new mongoose.Types.ObjectId().toString();

      jest.spyOn(migrationAlbumRepository, "findById").mockResolvedValue({
        _id: albumId,
        artistId,
        status: "DRAFT",
        title: "Spotify Import",
      });
      jest.spyOn(migrationArtistRepository, "findById").mockResolvedValue({
        _id: artistId,
        name: "Artist",
      });
      jest.spyOn(migrationTrackRepository, "findByAlbumId").mockResolvedValue([
        { title: "Track 1", audioStatus: "MISSING", audioKey: null },
      ]);

      await expect(publishAlbumToProduction(albumId, "user1", {})).rejects.toThrow(
        /missing audio files/i
      );
    });

    test("blocks re-publishing an already PUBLISHED draft album", async () => {
      const albumId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(migrationAlbumRepository, "findById").mockResolvedValue({
        _id: albumId,
        status: "PUBLISHED",
      });

      await expect(publishAlbumToProduction(albumId, "user1", {})).rejects.toThrow(
        /already been published/i
      );
    });
  });
});

