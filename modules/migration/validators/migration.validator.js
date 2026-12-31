import { body, param } from "express-validator";
import { parseSpotifyResource } from "../adapters/spotify/spotifyClient.js";

function isSpotifyInput(val) {
  return (
    typeof val === "string" &&
    (val.includes("spotify.com") || val.trim().startsWith("spotify:"))
  );
}

export const createBandcampMigrationValidator = [
  body("url")
    .trim()
    .notEmpty().withMessage("URL is required")
    .custom((val) => {
      if (isSpotifyInput(val)) {
        parseSpotifyResource(val, "artist");
        return true;
      }

      let parsed;
      try {
        parsed = new URL(val);
      } catch {
        throw new Error("Must be a valid URL");
      }

      if (!parsed.hostname.includes("bandcamp.com")) {
        throw new Error("Only Bandcamp or Spotify artist URLs are supported");
      }
      return true;
    }),
];

export const createSpotifyMigrationValidator = [
  body("url")
    .trim()
    .notEmpty().withMessage("Spotify artist URL or URI is required")
    .custom((val) => {
      parseSpotifyResource(val, "artist");
      return true;
    }),
];

export const migrationIdValidator = [
  param("id").isMongoId().withMessage("Invalid migration job ID"),
];
