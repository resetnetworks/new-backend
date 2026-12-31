import axios from "axios";
import config, { assertSpotifyConfig } from "../../config.js";

const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE_URL = "https://api.spotify.com/v1";
const TOKEN_REFRESH_BUFFER_MS = 60 * 1000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 1000;

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

let cachedToken = null;
let tokenExpiresAt = 0;
let inFlightTokenPromise = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Clears the cached Spotify OAuth2 access token.
 */
export function clearSpotifyTokenCache() {
  cachedToken = null;
  tokenExpiresAt = 0;
}

/**
 * Computes retry wait time in ms, honoring Spotify's Retry-After header (seconds).
 */
function computeRetryDelayMs(err, attempt, baseDelayMs) {
  const retryAfterHeader = err.response?.headers?.["retry-after"];
  const retryAfterSeconds = Number(retryAfterHeader);

  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return retryAfterSeconds * 1000;
  }

  const exponential = baseDelayMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 500);
  return exponential + jitter;
}

/**
 * Fetches and caches a Spotify Web API Client Credentials access token.
 * Deduplicates concurrent refresh calls via an in-flight promise.
 */
export async function getSpotifyAccessToken() {
  assertSpotifyConfig();

  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt - TOKEN_REFRESH_BUFFER_MS) {
    return cachedToken;
  }

  if (inFlightTokenPromise) {
    return inFlightTokenPromise;
  }

  inFlightTokenPromise = (async () => {
    const credentials = Buffer.from(
      `${config.SPOTIFY_CLIENT_ID}:${config.SPOTIFY_CLIENT_SECRET}`
    ).toString("base64");

    const response = await axios.post(
      SPOTIFY_TOKEN_URL,
      "grant_type=client_credentials",
      {
        timeout: config.SPOTIFY_REQUEST_TIMEOUT_MS,
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );

    const { access_token: accessToken, expires_in: expiresIn } =
      response.data || {};

    if (!accessToken) {
      throw new Error("Spotify token endpoint did not return an access_token");
    }

    cachedToken = accessToken;
    tokenExpiresAt = Date.now() + (Number(expiresIn) || 3600) * 1000;
    return cachedToken;
  })();

  try {
    return await inFlightTokenPromise;
  } finally {
    inFlightTokenPromise = null;
  }
}

/**
 * Executes an authenticated GET request against the Spotify Web API with
 * automatic token refresh on 401 and exponential backoff on 429/5xx/network errors.
 */
export async function spotifyGet(
  pathOrUrl,
  params = {},
  {
    maxRetries = DEFAULT_MAX_RETRIES,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
  } = {}
) {
  const url = pathOrUrl.startsWith("http")
    ? pathOrUrl
    : `${SPOTIFY_API_BASE_URL}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;

  let tokenRefreshedOn401 = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const token = await getSpotifyAccessToken();

    try {
      const response = await axios.get(url, {
        timeout: config.SPOTIFY_REQUEST_TIMEOUT_MS,
        params: pathOrUrl.startsWith("http") ? undefined : params,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });

      return response.data;
    } catch (err) {
      const status = err.response?.status;

      if (status === 401 && !tokenRefreshedOn401) {
        tokenRefreshedOn401 = true;
        clearSpotifyTokenCache();
        continue;
      }

      const isRetryable = !status || RETRYABLE_STATUS_CODES.has(status);
      if (isRetryable && attempt < maxRetries) {
        const waitMs = computeRetryDelayMs(err, attempt, baseDelayMs);
        console.warn(
          `[SpotifyClient] Request failed (Status: ${status || "Network Error"}) for ${url}. Retrying in ${Math.round(waitMs)}ms...`
        );
        await sleep(waitMs);
        continue;
      }

      err.statusCode = status || 503;
      err.isRetryable = isRetryable;
      throw err;
    }
  }
}

/**
 * Parses a Spotify URL or URI into `{ type, id }`.
 * Supports `https://open.spotify.com/[intl-xx/]artist|album/{id}` and `spotify:artist|album:{id}`.
 */
export function parseSpotifyResource(input, expectedType = null) {
  if (!input || typeof input !== "string") {
    const err = new Error("Spotify URL or URI is required");
    err.statusCode = 400;
    err.isRetryable = false;
    throw err;
  }

  const trimmed = input.trim();
  const uriMatch = trimmed.match(/^spotify:(artist|album):([a-zA-Z0-9]+)$/);
  if (uriMatch) {
    const [, type, id] = uriMatch;
    if (expectedType && type !== expectedType) {
      const err = new Error(`Expected Spotify ${expectedType} URI, got ${type}`);
      err.statusCode = 400;
      err.isRetryable = false;
      throw err;
    }
    return { type, id };
  }

  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname.endsWith("spotify.com")) {
      throw new Error("Not a Spotify domain");
    }

    const urlMatch = parsed.pathname.match(
      /^\/(?:intl-[a-z-]+\/)?(artist|album)\/([a-zA-Z0-9]+)/
    );
    if (!urlMatch) {
      throw new Error("Unsupported Spotify path");
    }

    const [, type, id] = urlMatch;
    if (expectedType && type !== expectedType) {
      const err = new Error(`Expected Spotify ${expectedType} URL, got ${type}`);
      err.statusCode = 400;
      err.isRetryable = false;
      throw err;
    }

    return { type, id };
  } catch (err) {
    if (err.statusCode === 400) throw err;
    const validationErr = new Error(`Invalid Spotify URL or URI: ${input}`);
    validationErr.statusCode = 400;
    validationErr.isRetryable = false;
    throw validationErr;
  }
}

/**
 * Fetches all paginated items from a Spotify Web API collection endpoint.
 */
async function spotifyGetAllPages(path, params = {}) {
  const items = [];
  let nextUrl = null;
  let firstPage = true;

  while (firstPage || nextUrl) {
    const page = firstPage
      ? await spotifyGet(path, { limit: 50, ...params })
      : await spotifyGet(nextUrl);

    firstPage = false;
    if (Array.isArray(page?.items)) {
      items.push(...page.items);
    }
    nextUrl = page?.next || null;
  }

  return items;
}

/**
 * Fetches Spotify artist metadata and all paginated album/single URLs.
 */
export async function scrapeArtistPage(artistUrl) {
  if (process.env.MOCK_MIGRATION === "true") {
    return {
      id: "mock-artist",
      name: "Mock Spotify Artist",
      bio: "",
      genres: ["synthwave", "electronic"],
      image: "https://f4.bcbits.com/img/001234_10.jpg",
      albumUrls: ["https://open.spotify.com/album/mock-album"],
    };
  }

  const { id } = parseSpotifyResource(artistUrl, "artist");

  const [artist, releases] = await Promise.all([
    spotifyGet(`/artists/${id}`),
    spotifyGetAllPages(`/artists/${id}/albums`, {
      include_groups: "album,single",
    }),
  ]);

  const albumUrls = new Set();
  for (const release of releases) {
    if (!release?.id) continue;
    const url =
      release.external_urls?.spotify ||
      `https://open.spotify.com/album/${release.id}`;
    albumUrls.add(url);
  }

  return {
    id: artist.id,
    name: artist.name,
    bio: "",
    genres: artist.genres || [],
    image: artist.images?.[0]?.url || "",
    albumUrls: Array.from(albumUrls),
  };
}

/**
 * Fetches Spotify album metadata and its complete paginated tracklist.
 */
export async function scrapeAlbumPage(albumUrl) {
  if (process.env.MOCK_MIGRATION === "true") {
    return {
      id: "mock-album",
      title: "Mock Spotify Album",
      releaseDate: "2026-08-01",
      releaseDatePrecision: "day",
      genres: ["pop", "dance"],
      coverImage: "https://f4.bcbits.com/img/a1234_10.jpg",
      label: "Mock Label",
      albumType: "album",
      tracks: [
        {
          title: "Spotify Mock Track 1",
          trackNumber: 1,
          discNumber: 1,
          durationMs: 195000,
          duration: 195,
          explicit: false,
          isrc: null,
        },
      ],
      sourceUrl: albumUrl,
    };
  }

  const { id } = parseSpotifyResource(albumUrl, "album");
  const album = await spotifyGet(`/albums/${id}`);

  const rawTracks = Array.isArray(album.tracks?.items)
    ? [...album.tracks.items]
    : [];

  let nextTracksUrl = album.tracks?.next || null;
  while (nextTracksUrl) {
    const page = await spotifyGet(nextTracksUrl);
    if (Array.isArray(page?.items)) {
      rawTracks.push(...page.items);
    }
    nextTracksUrl = page?.next || null;
  }

  const tracks = rawTracks
    .filter(Boolean)
    .map((track) => ({
      title: track.name,
      trackNumber: track.track_number || 1,
      discNumber: track.disc_number || 1,
      durationMs: track.duration_ms || 0,
      duration: Math.round((track.duration_ms || 0) / 1000),
      explicit: Boolean(track.explicit),
      isrc: track.external_ids?.isrc || null,
    }));

  return {
    id: album.id,
    title: album.name,
    releaseDate: album.release_date || null,
    releaseDatePrecision: album.release_date_precision || null,
    genres: album.genres || [],
    coverImage: album.images?.[0]?.url || "",
    label: album.label || "",
    albumType: album.album_type || "album",
    tracks,
    sourceUrl: album.external_urls?.spotify || albumUrl,
  };
}
