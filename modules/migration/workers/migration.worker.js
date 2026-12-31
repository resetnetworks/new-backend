import { Worker, UnrecoverableError } from "bullmq";
import { redisConnection } from "../../../queue/connection.js";
import { migrationJobRepository } from "../repositories/migrationJob.repository.js";
import { migrationSourceRepository } from "../repositories/migrationSource.repository.js";
import { migrationArtistRepository } from "../repositories/migrationArtist.repository.js";
import { migrationAlbumRepository } from "../repositories/migrationAlbum.repository.js";
import { migrationTrackRepository } from "../repositories/migrationTrack.repository.js";
import { discoverArtistAlbums, scrapeSingleAlbum } from "../adapters/bandcamp/scraper/bandcampScraper.js";
import { parseArtistHtml, parseAlbumHtml } from "../adapters/bandcamp/parser/bandcampParser.js";
import { normalizeData as normalizeBandcampData } from "../adapters/bandcamp/normalizer/bandcampNormalizer.js";
import { assetDownloaderService } from "../services/downloader.service.js";
import { migrationQueue } from "../jobs/migration.queue.js";

// Spotify imports
import { scrapeArtistPage, scrapeAlbumPage } from "../adapters/spotify/spotifyClient.js";
import { normalizeSpotifyData } from "../adapters/spotify/spotifyNormalizer.js";

const CONCURRENCY = 2;
const TERMINAL_STATUS_CODES = new Set([400, 401, 403, 404]);

function isSpotifyJob(dbJob) {
  return dbJob.source === "spotify" || Boolean(dbJob.sourceUrl?.includes("spotify.com") || dbJob.sourceUrl?.startsWith("spotify:"));
}

function isTerminalError(err) {
  if (err?.isRetryable === false) return true;
  const status = err?.statusCode || err?.response?.status;
  return Boolean(status && TERMINAL_STATUS_CODES.has(status));
}

function isFinalAttempt(job) {
  const maxAttempts = job?.opts?.attempts || 1;
  return (job?.attemptsMade || 0) + 1 >= maxAttempts;
}

async function enqueueFinalizeIfLast(jobId, index, total) {
  if (index + 1 === total) {
    await migrationQueue.add(
      "process-migration",
      { jobId, step: "finalize" },
      { jobId: `${jobId}-finalize` }
    );
  }
}

async function downloadArtistAvatar(jobId) {
  const artist = await migrationArtistRepository.findByJobId(jobId);
  if (!artist || !artist.image || artist.image.startsWith("covers/")) return;

  try {
    const s3Key = await assetDownloaderService.downloadAsset(jobId, "artist_image", artist.image);
    if (s3Key) {
      artist.image = s3Key;
      await artist.save();
      await migrationJobRepository.updateStatistics(jobId, { assetsCount: 1 });
    }
  } catch (err) {
    console.error(`[MigrationWorker] Artist image download error for Job ${jobId}:`, err.message);
    await migrationJobRepository.updateStatistics(jobId, { failedAssetsCount: 1 });
  }
}

/**
 * Worker Subtask 1: Discovers artist metadata and discography URLs, persists
 * idempotent artist/source snapshots, and fans out deduplicated scrape-album jobs.
 */
async function handleDiscoveryStep(dbJob, jobId) {
  await migrationJobRepository.updateStatus(jobId, "SCRAPING", 10, "Discovering artist discography");
  const isSpotify = isSpotifyJob(dbJob);

  let artistInfo = { name: "Unknown Artist", bio: "", image: null, genres: [] };
  let discoveredAlbumUrls = [];

  if (isSpotify) {
    const spotifyArtist = await scrapeArtistPage(dbJob.sourceUrl);
    artistInfo = {
      name: spotifyArtist.name || "Unknown Artist",
      bio: spotifyArtist.bio || "",
      image: spotifyArtist.image || null,
      genres: spotifyArtist.genres || [],
    };
    discoveredAlbumUrls = spotifyArtist.albumUrls || [];
  } else {
    const discovery = await discoverArtistAlbums(dbJob.sourceUrl);
    const parsedArtist = parseArtistHtml(discovery.artistHtml);
    artistInfo = {
      name: parsedArtist.name || "Unknown Artist",
      bio: parsedArtist.bio || "",
      image: parsedArtist.image || null,
      genres: parsedArtist.genres || [],
      location: parsedArtist.location || null,
    };
    discoveredAlbumUrls = discovery.albumUrls || [];
  }

  const albumUrls = Array.from(new Set(discoveredAlbumUrls.filter(Boolean)));

  // Persist normalized artist record idempotently
  const existingArtist = await migrationArtistRepository.findByJobId(jobId);
  if (existingArtist) {
    await migrationArtistRepository.updateByJobId(jobId, { migrationJobId: jobId, ...artistInfo });
  } else {
  }

  // Persist raw discovery snapshot once per job
  const existingSource = await migrationSourceRepository.findByJobId(jobId);
  if (!existingSource) {
    await migrationSourceRepository.create({
      migrationJobId: jobId,
      source: isSpotify ? "spotify" : dbJob.source,
      rawData: { artist: artistInfo, albumUrls },
    });
  }

  if (albumUrls.length === 0) {
    await migrationJobRepository.updateStatus(jobId, "READY", 100, "Ready for Import (0 albums found)");
    return;
  }

  await migrationJobRepository.update(jobId, {
    statistics: {
      albumsCount: 0,
      tracksCount: 0,
      assetsCount: 0,
      failedAlbumsCount: 0,
      failedAssetsCount: 0,
    },
  });

  console.log(`[MigrationWorker] Discovered ${albumUrls.length} albums for Job ${jobId}. Enqueuing queue jobs...`);
  for (let i = 0; i < albumUrls.length; i++) {
    await migrationQueue.add(
      "process-migration",
      {
        jobId,
        step: "scrape-album",
        source: isSpotify ? "spotify" : "bandcamp",
        albumUrl: albumUrls[i],
        index: i,
        total: albumUrls.length,
      },
      {
        jobId: `${jobId}-album-${i}`,
      }
    );
  }

  await migrationJobRepository.updateStatus(jobId, "SCRAPING", 15, `Queued ${albumUrls.length} album tasks`);
}

/**
 * Worker Subtask 2: Hydrates a single album, streams cover artwork to S3, and
 * persists idempotent MigrationAlbum and MigrationTrack records across retries.
 */
async function handleScrapeAlbumStep(dbJob, job, { jobId, albumUrl, index, total }) {
  const isSpotify = isSpotifyJob(dbJob);
  const artistRecord = await migrationArtistRepository.findByJobId(jobId);

  try {
    let parsedAlbum;
    if (isSpotify) {
      const rawAlbum = await scrapeAlbumPage(albumUrl);
      const normalized = normalizeSpotifyData({ artist: artistRecord, albums: [rawAlbum] }, jobId);
      parsedAlbum = normalized.albums[0];
    } else {
      const rawAlbum = await scrapeSingleAlbum(albumUrl, dbJob.sourceUrl);
      const parsed = parseAlbumHtml(rawAlbum.html, albumUrl);
      const normalized = normalizeBandcampData({ artist: artistRecord, albums: [parsed] }, jobId);
      parsedAlbum = normalized.albums[0];
    }

    if (parsedAlbum) {
      const existingAlbums = await migrationAlbumRepository.findByJobId(jobId);
      let albumRecord = existingAlbums.find(
        (a) => a.sourceUrl === albumUrl || (parsedAlbum.sourceUrl && a.sourceUrl === parsedAlbum.sourceUrl)
      );

      const isNewAlbum = !albumRecord;
      let s3CoverKey = albumRecord?.coverImage || parsedAlbum.coverImage || null;

      if (s3CoverKey && !s3CoverKey.startsWith("covers/")) {
        try {
          const downloadedKey = await assetDownloaderService.downloadAsset(jobId, "album_cover", s3CoverKey);
          if (downloadedKey) s3CoverKey = downloadedKey;
        } catch (err) {
          console.error(`[MigrationWorker] Cover image download error for ${albumUrl}:`, err.message);
          await migrationJobRepository.updateStatistics(jobId, { failedAssetsCount: 1 });
        }
      }

      if (isNewAlbum) {
        albumRecord = await migrationAlbumRepository.create({
          migrationJobId: jobId,
          artistId: artistRecord ? artistRecord._id : null,
          title: parsedAlbum.title,
          description: parsedAlbum.description,
          releaseDate: parsedAlbum.releaseDate,
          genres: parsedAlbum.genres,
          coverImage: s3CoverKey,
          sourceUrl: albumUrl,
        });
      } else if (s3CoverKey && albumRecord.coverImage !== s3CoverKey) {
        albumRecord = await migrationAlbumRepository.update(albumRecord._id, { coverImage: s3CoverKey });
      }

      const existingTracks = await migrationTrackRepository.findByAlbumId(albumRecord._id);
      const existingTrackKeys = new Set(
        existingTracks.map((t) => `${t.trackNumber}:${t.title}`)
      );

      let newTrackCount = 0;
      for (const track of parsedAlbum.tracks || []) {
        const trackKey = `${track.trackNumber}:${track.title}`;
        if (existingTrackKeys.has(trackKey)) continue;

        await migrationTrackRepository.create({
          migrationAlbumId: albumRecord._id,
          title: track.title,
          duration: track.duration,
          trackNumber: track.trackNumber,
          lyrics: track.lyrics,
          credits: track.credits,
          audioStatus: track.audioStatus,
          audioKey: track.audioKey || track.audioUrl || null,
          artwork: s3CoverKey,
        });
        existingTrackKeys.add(trackKey);
        newTrackCount++;
      }

      if (isNewAlbum || newTrackCount > 0) {
        await migrationJobRepository.updateStatistics(jobId, {
          albumsCount: isNewAlbum ? 1 : 0,
          tracksCount: newTrackCount,
          assetsCount: isNewAlbum && s3CoverKey && s3CoverKey.startsWith("covers/") ? 1 : 0,
        });
      }
    }
  } catch (err) {
    const terminal = isTerminalError(err);
    if (!terminal && !isFinalAttempt(job)) {
      throw err;
    }

    console.error(`[MigrationWorker] Album ${albumUrl} permanently failed for Job ${jobId}:`, err.message);
    await migrationJobRepository.updateStatistics(jobId, { failedAlbumsCount: 1 });
    await enqueueFinalizeIfLast(jobId, index, total);

    if (terminal) {
      throw new UnrecoverableError(err.message);
    }
    throw err;
  }

  const currentProgress = Math.min(95, 15 + Math.round(((index + 1) / total) * 80));
  await migrationJobRepository.updateStatus(
    jobId,
    currentProgress >= 90 ? "NORMALIZING" : "SCRAPING",
    currentProgress,
    `Ingested album (${index + 1}/${total})`
  );

  await enqueueFinalizeIfLast(jobId, index, total);
}

export const migrationWorker = new Worker(
  "migrationQueue",
  async (job) => {
    const { jobId, step, albumUrl, index, total } = job.data;
    console.log(`[MigrationWorker] Processing Job ${jobId} at step: ${step}${albumUrl ? ` (${albumUrl})` : ""}`);

    const dbJob = await migrationJobRepository.findById(jobId);
    if (!dbJob) {
      throw new Error(`Migration job ${jobId} not found in database`);
    }

    if (dbJob.status === "FAILED" && dbJob.currentStep === "CANCELLED") {
      console.log(`[MigrationWorker] Job ${jobId} is cancelled. Skipping.`);
      return;
    }

    try {
      if (step === "discover" || step === "scrape") {
        await handleDiscoveryStep(dbJob, jobId);
      } else if (step === "scrape-album") {
        await handleScrapeAlbumStep(dbJob, job, { jobId, albumUrl, index, total });
      } else if (step === "download-assets") {
        await migrationJobRepository.updateStatus(jobId, "DOWNLOADING_ASSETS", 90, "Downloading avatar assets");
        await downloadArtistAvatar(jobId);
        await migrationQueue.add(
          "process-migration",
          { jobId, step: "finalize" },
          { jobId: `${jobId}-finalize` }
        );
      } else if (step === "finalize") {
        await downloadArtistAvatar(jobId);

        const latestJob = await migrationJobRepository.findById(jobId);
        const albumsCount = latestJob?.statistics?.albumsCount || 0;
        const failedAlbumsCount = latestJob?.statistics?.failedAlbumsCount || 0;

        if (albumsCount === 0 && failedAlbumsCount > 0) {
          await migrationJobRepository.updateStatus(
            jobId,
            "FAILED",
            latestJob?.progress || 95,
            "FAILED: All albums failed",
            `All ${failedAlbumsCount} album(s) failed to ingest`
          );
          return;
        }

        const readyMessage =
          failedAlbumsCount > 0
            ? `Ready for Import (${failedAlbumsCount} album(s) skipped)`
            : "Ready for Import";

        await migrationJobRepository.updateStatus(jobId, "READY", 100, readyMessage);
      }
    } catch (err) {
      console.error(`[MigrationWorker] Job ${jobId} failed at step ${step}:`, err.message);
      const terminal = isTerminalError(err);
      if (
        (step === "discover" || step === "scrape" || step === "finalize") &&
        (terminal || isFinalAttempt(job))
      ) {
        await migrationJobRepository.updateStatus(jobId, "FAILED", dbJob.progress, `FAILED: ${step}`, err.message);
      }
      if (terminal && !(err instanceof UnrecoverableError)) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
  },
  {
    connection: redisConnection,
    concurrency: CONCURRENCY,
    limiter: {
      max: 5,
      duration: 10000,
    },
  }
);

migrationWorker.on("failed", (job, err) => {
  console.error(`[MigrationWorker] BullMQ Job ${job?.id} failed (Step: ${job?.data?.step}):`, err.message);
});

export default migrationWorker;
