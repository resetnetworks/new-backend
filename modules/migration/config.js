export default {
  MONGO_URL: process.env.MONGO_URL,
  AWS_S3_BUCKET: process.env.AWS_S3_BUCKET || "reset-streaming",
  PORT: process.env.PORT || 4000,
  NODE_ENV: process.env.NODE_ENV || "development",
  SPOTIFY_CLIENT_ID: process.env.SPOTIFY_CLIENT_ID || "",
  SPOTIFY_CLIENT_SECRET: process.env.SPOTIFY_CLIENT_SECRET || "",
  SPOTIFY_REQUEST_TIMEOUT_MS:
    Number(process.env.SPOTIFY_REQUEST_TIMEOUT_MS) || 15000,
};

/**
 * Validates that Spotify API credentials are configured when live Spotify
 * requests are executed (skipped when MOCK_MIGRATION=true).
 */
export function assertSpotifyConfig() {
  if (process.env.MOCK_MIGRATION === "true") {
    return;
  }

  if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_CLIENT_SECRET) {
    throw new Error(
      "Missing Spotify API credentials: set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in environment."
    );
  }
}
