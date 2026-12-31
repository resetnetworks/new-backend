/**
 * Parses Spotify's variable-precision release_date ("YYYY", "YYYY-MM", "YYYY-MM-DD")
 * into a UTC Date instance, or returns null if missing/invalid.
 */
export function parseSpotifyReleaseDate(releaseDate, precision = null) {
  if (!releaseDate) return null;

  if (releaseDate instanceof Date) {
    return Number.isNaN(releaseDate.getTime()) ? null : releaseDate;
  }

  if (typeof releaseDate !== "string") return null;
  const trimmed = releaseDate.trim();
  if (!trimmed) return null;

  const yearOnly = trimmed.match(/^(\d{4})$/);
  if (yearOnly || precision === "year") {
    const year = Number((yearOnly && yearOnly[1]) || trimmed.slice(0, 4));
    if (Number.isInteger(year) && year >= 1900 && year <= 9999) {
      return new Date(Date.UTC(year, 0, 1));
    }
    return null;
  }

  const yearMonth = trimmed.match(/^(\d{4})-(\d{2})$/);
  if (yearMonth || precision === "month") {
    const match = yearMonth || trimmed.match(/^(\d{4})-(\d{2})/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month >= 1 && month <= 12) {
      return new Date(Date.UTC(year, month - 1, 1));
    }
    return null;
  }

  const fullDate = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (fullDate) {
    const year = Number(fullDate[1]);
    const month = Number(fullDate[2]);
    const day = Number(fullDate[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const fallback = new Date(trimmed);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

/**
 * Normalizes track duration to whole seconds from durationMs or duration.
 */
function normalizeTrackDuration(track) {
  if (Number.isFinite(track?.durationMs) && track.durationMs >= 0) {
    return Math.round(track.durationMs / 1000);
  }
  if (Number.isFinite(track?.duration) && track.duration >= 0) {
    return Math.round(track.duration);
  }
  return 0;
}

/**
 * Normalizes Spotify artist and album/track payloads into the migration module's
 * canonical artist, album, and track structures.
 */
export function normalizeSpotifyData(scrapedData, migrationJobId) {
  const artist = scrapedData?.artist || {};
  const albums = Array.isArray(scrapedData?.albums) ? scrapedData.albums : [];

  const normalizedArtist = {
    migrationJobId,
    name: (artist.name || "Unknown Artist").trim(),
    bio: (artist.bio || "").trim(),
    image: artist.image || null,
    location: artist.location || null,
    socialLinks: Array.isArray(artist.socialLinks)
      ? artist.socialLinks
      : Array.isArray(artist.socials)
        ? artist.socials
        : [],
    genres: Array.isArray(artist.genres) ? artist.genres : [],
  };

  const normalizedAlbums = albums.filter(Boolean).map((album) => {
    const coverImage = album.coverImage || null;
    const rawTracks = Array.isArray(album.tracks) ? [...album.tracks] : [];

    rawTracks.sort((a, b) => {
      const discDiff = (a.discNumber || 1) - (b.discNumber || 1);
      if (discDiff !== 0) return discDiff;
      return (a.trackNumber || 0) - (b.trackNumber || 0);
    });

    return {
      title: (album.title || "Untitled Album").trim(),
      description: album.label ? `Released by ${album.label}`.trim() : "",
      releaseDate: parseSpotifyReleaseDate(
        album.releaseDate,
        album.releaseDatePrecision
      ),
      genres: Array.isArray(album.genres) ? album.genres : [],
      coverImage,
      sourceUrl: album.sourceUrl || null,
      tracks: rawTracks.map((track, idx) => ({
        title: (track.title || `Track ${idx + 1}`).trim(),
        duration: normalizeTrackDuration(track),
        trackNumber: Number(track.trackNumber) > 0 ? Number(track.trackNumber) : idx + 1,
        lyrics: "",
        credits: track.isrc ? `ISRC: ${track.isrc}` : "",
        audioStatus: "MISSING",
        artwork: coverImage,
      })),
    };
  });

  return {
    artist: normalizedArtist,
    albums: normalizedAlbums,
  };
}
