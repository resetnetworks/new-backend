// modules/analytics/interfaces/analytics.controller.js
import crypto, { randomUUID } from "crypto";
import mongoose from "mongoose";
import { StatusCodes } from "http-status-codes";
import { eventDispatcher } from "../application/eventDispatcher.js";
import { analyticsService } from "../application/analytics.service.js";
import { analyticsRepository } from "../infrastructure/analytics.repository.js";
import { MAX_BATCH_EVENT_SIZE } from "../domain/analytics.constants.js";
import { isServerOnlyEventName } from "../domain/event.types.js";
import { Song } from "../../../models/song.model.js";

const PLATFORM_FUNNEL_TARGETS = new Set(["all", "platform", "total"]);

const hasRole = (user, allowedRoles) => {
  const role = user?.role;
  const userRoles = Array.isArray(role) ? role : role ? [role] : [];
  return userRoles.some((r) => allowedRoles.includes(r));
};

const hasAdminRole = (user) => hasRole(user, ["admin"]);

const authorizeStatsAccess = (req, res, allowedRoles = ["artist", "admin"]) => {
  if (!req.user) {
    res.status(StatusCodes.UNAUTHORIZED).json({
      success: false,
      message: "Authentication required to access statistics",
    });
    return false;
  }

  if (!hasRole(req.user, allowedRoles)) {
    res.status(StatusCodes.FORBIDDEN).json({
      success: false,
      message: "Access denied",
    });
    return false;
  }

  return true;
};

/**
 * Rejects unauthenticated requests with 401 when optional authenticateUser leaves req.user null.
 */
export const requireAuthenticatedUser = (req, res, next) => {
  if (!req.user) {
    return res.status(StatusCodes.UNAUTHORIZED).json({
      success: false,
      message: "Authentication required",
    });
  }
  return next();
};

/**
 * Infer device type, browser, and OS from User-Agent header
 */
const parseUserAgent = (userAgent = "") => {
  const ua = userAgent.toLowerCase();
  let deviceType = "desktop";
  let operatingSystem = "unknown";
  let browser = "unknown";

  // Device
  if (/mobile|iphone|ipod|android.*mobile|blackberry|windows phone/i.test(ua)) {
    deviceType = "mobile";
  } else if (/ipad|tablet|android(?!.*mobile)/i.test(ua)) {
    deviceType = "tablet";
  }

  // OS
  if (/windows/i.test(ua)) operatingSystem = "Windows";
  else if (/macintosh|mac os x/i.test(ua)) operatingSystem = "macOS";
  else if (/android/i.test(ua)) operatingSystem = "Android";
  else if (/iphone|ipad|ipod/i.test(ua)) operatingSystem = "iOS";
  else if (/linux/i.test(ua)) operatingSystem = "Linux";

  // Browser
  if (/edg\//i.test(ua)) browser = "Edge";
  else if (/chrome|crios/i.test(ua)) browser = "Chrome";
  else if (/firefox|fxios/i.test(ua)) browser = "Firefox";
  else if (/safari/i.test(ua) && !/chrome/i.test(ua)) browser = "Safari";

  return { deviceType, operatingSystem, browser };
};

/**
 * Hash IP address for privacy-preserving unique counts
 */
const hashIp = (ip = "") => {
  if (!ip) return null;
  return crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16);
};

export const trackClientEvent = async (req, res) => {
  try {
    const { eventId, eventType, eventName, funnelId, artistId, planId, metadata, properties } = req.body;

    const resolvedEventType = eventType || eventName;
    if (isServerOnlyEventName(resolvedEventType)) {
      return res.status(StatusCodes.FORBIDDEN).json({
        success: false,
        message: "Server-authoritative event type cannot be ingested from client",
      });
    }

    const userId = req.user?._id ? req.user._id.toString() : null;
    const isValidArtistId = artistId && mongoose.Types.ObjectId.isValid(artistId);

    const eventPayload = {
      eventId: eventId || randomUUID(),
      funnelId: funnelId || randomUUID(),
      eventType: resolvedEventType,
      eventName: resolvedEventType,
      userId,
      artistId: isValidArtistId ? artistId : null,
      planId: planId || null,
      metadata: {
        ...(metadata || properties || {}),
        ...(!isValidArtistId && artistId ? { rawArtistIdentifier: artistId } : {}),
      },
      properties: {
        ...(properties || metadata || {}),
        ...(!isValidArtistId && artistId ? { rawArtistIdentifier: artistId } : {}),
      },
      timestamp: new Date(),
      occurredAt: new Date(),
    };

    await analyticsService.trackEvent(eventPayload);

    return res.status(StatusCodes.ACCEPTED).json({
      success: true,
      eventId: eventPayload.eventId,
      funnelId: eventPayload.funnelId,
    });
  } catch (error) {
    console.error("[AnalyticsController] trackClientEvent error:", error);
    return res.status(error.status || StatusCodes.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: error.message || "Failed to process analytics event",
    });
  }
};

export const getFunnelAnalytics = async (req, res) => {
  try {
    if (!authorizeStatsAccess(req, res, ["artist", "admin"])) {
      return;
    }

    const { artistId } = req.params;
    const { startDate, endDate, range } = req.query;
    const isAdmin = hasAdminRole(req.user);

    let normalizedArtistId = null;

    if (isAdmin) {
      if (!artistId || PLATFORM_FUNNEL_TARGETS.has(artistId)) {
        normalizedArtistId = null;
      } else if (mongoose.Types.ObjectId.isValid(artistId)) {
        normalizedArtistId = artistId;
      } else {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Invalid artistId",
        });
      }
    } else {
      if (!req.user.artistId) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          message: "Access denied",
        });
      }

      if (!artistId || PLATFORM_FUNNEL_TARGETS.has(artistId)) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          message: "Access denied",
        });
      }

      if (!mongoose.Types.ObjectId.isValid(artistId)) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Invalid artistId",
        });
      }

      if (String(artistId) !== String(req.user.artistId)) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          message: "Access denied",
        });
      }

      normalizedArtistId = String(req.user.artistId);
    }

    const metrics = await analyticsService.getFunnelMetrics({
      artistId: normalizedArtistId,
      startDate,
      endDate,
      range,
    });

    return res.status(StatusCodes.OK).json({
      success: true,
      data: metrics,
    });
  } catch (error) {
    console.error("[AnalyticsController] getFunnelAnalytics error:", error);
    return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: "Failed to retrieve funnel analytics",
    });
  }
};

export const getFunnelJourney = async (req, res) => {
  try {
    if (!authorizeStatsAccess(req, res, ["admin"])) {
      return;
    }

    const { funnelId } = req.params;

    if (!funnelId) {
      return res.status(StatusCodes.BAD_REQUEST).json({
        success: false,
        message: "funnelId is required",
      });
    }

    const events = await analyticsRepository.getEventsByFunnelId(funnelId);
    const attempt = await analyticsRepository.findCheckoutAttemptByFunnelId(funnelId);

    return res.status(StatusCodes.OK).json({
      success: true,
      data: {
        funnelId,
        attempt,
        events,
      },
    });
  } catch (error) {
    console.error("[AnalyticsController] getFunnelJourney error:", error);
    return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: "Failed to retrieve funnel journey",
    });
  }
};

export const analyticsController = {
  trackClientEvent,
  getFunnelAnalytics,
  getFunnelJourney,

  /**
   * POST /api/v1/analytics/events
   * Accepts a single event or a batch: { events: [...] }
   */
  async ingestEvents(req, res) {
    try {
      const rawEvents = Array.isArray(req.body.events)
        ? req.body.events
        : (req.body.eventName || req.body.eventType)
        ? [req.body]
        : [];

      if (rawEvents.length === 0) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Request must include an event object or an 'events' array",
        });
      }

      if (rawEvents.length > MAX_BATCH_EVENT_SIZE) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: `Batch exceeds maximum limit of ${MAX_BATCH_EVENT_SIZE} events`,
        });
      }

      // Extract client network & device hints from request headers
      const userAgent = req.headers["user-agent"] || "";
      const { deviceType, operatingSystem, browser } = parseUserAgent(userAgent);
      const rawCountry = req.headers["cf-ipcountry"] || req.headers["x-country-code"] || null;
      const clientIp = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket?.remoteAddress || "";
      const ipHash = hashIp(clientIp);

      const headerAnonymousId = req.headers["x-anonymous-id"] || null;
      const headerSessionId = req.headers["x-session-id"] || null;
      const authenticatedUserId = req.user?._id || null;

      // Partition client-allowed vs server-authoritative events before enrichment/dispatch
      const allowedIndices = [];
      const enrichedEvents = [];
      const resultsByIndex = new Array(rawEvents.length);

      rawEvents.forEach((ev, idx) => {
        const resolvedEventName = ev.eventName || ev.eventType;
        if (isServerOnlyEventName(resolvedEventName)) {
          resultsByIndex[idx] = {
            success: false,
            eventId: ev.eventId || null,
            error: "Server-authoritative event type cannot be ingested from client",
          };
          return;
        }

        const existingContext = ev.context || {};
        const existingProperties = ev.properties || ev.metadata || {};
        allowedIndices.push(idx);
        enrichedEvents.push({
          ...ev,
          eventName: resolvedEventName,
          eventType: resolvedEventName,
          userId: ev.userId || authenticatedUserId,
          anonymousId: ev.anonymousId || headerAnonymousId || null,
          sessionId: ev.sessionId || headerSessionId || null,
          properties: {
            ...existingProperties,
            userEmail: req.user?.email || existingProperties.userEmail || null,
          },
          context: {
            country: existingContext.country || rawCountry,
            region: existingContext.region || null,
            city: existingContext.city || null,
            deviceType: existingContext.deviceType || deviceType,
            operatingSystem: existingContext.operatingSystem || operatingSystem,
            browser: existingContext.browser || browser,
            platform: existingContext.platform || "web",
            ipHash: existingContext.ipHash || ipHash,
          },
        });
      });

      if (enrichedEvents.length === 0) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          accepted: 0,
          rejected: resultsByIndex.length,
          message: "Server-authoritative event types cannot be ingested from client",
          results: resultsByIndex,
        });
      }

      // Dispatch allowed events to asynchronous BullMQ queue
      const dispatchResults = await eventDispatcher.publishBatch(enrichedEvents);
      dispatchResults.forEach((r, i) => {
        resultsByIndex[allowedIndices[i]] = {
          success: r.success,
          eventId: r.eventId,
          error: r.error,
        };
      });

      const accepted = resultsByIndex.filter((r) => r.success).length;
      const rejected = resultsByIndex.filter((r) => !r.success).length;

      return res.status(StatusCodes.ACCEPTED).json({
        success: true,
        accepted,
        rejected,
        results: resultsByIndex,
      });
    } catch (err) {
      console.error("[AnalyticsController] Ingestion error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: "Failed to ingest analytics events",
      });
    }
  },

  /**
   * GET /api/v1/analytics/songs/:songId/stats
   */
  async getSongStats(req, res) {
    try {
      if (!authorizeStatsAccess(req, res, ["artist", "admin"])) {
        return;
      }

      const { songId } = req.params;
      if (!songId || !mongoose.Types.ObjectId.isValid(songId)) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Invalid songId",
        });
      }

      if (!hasAdminRole(req.user)) {
        if (!req.user.artistId) {
          return res.status(StatusCodes.FORBIDDEN).json({
            success: false,
            message: "Access denied",
          });
        }

        const song = await Song.findById(songId).select("artist").lean();
        if (!song) {
          return res.status(StatusCodes.NOT_FOUND).json({
            success: false,
            message: "Song not found",
          });
        }

        if (String(song.artist) !== String(req.user.artistId)) {
          return res.status(StatusCodes.FORBIDDEN).json({
            success: false,
            message: "Access denied",
          });
        }
      }

      const { startDate, endDate, limit } = req.query;
      const stats = await analyticsService.getSongStats(songId, {
        startDate,
        endDate,
        limit: limit ? parseInt(limit, 10) : 30,
      });

      return res.status(StatusCodes.OK).json({ success: true, data: stats });
    } catch (err) {
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message,
      });
    }
  },

  /**
   * GET /api/v1/analytics/artists/:artistId/stats
   */
  async getArtistStats(req, res) {
    try {
      if (!authorizeStatsAccess(req, res, ["artist", "admin"])) {
        return;
      }

      const artistId = req.params.artistId || req.user?.artistId;
      if (!artistId || !mongoose.Types.ObjectId.isValid(artistId)) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Valid artistId is required",
        });
      }

      if (!hasAdminRole(req.user)) {
        if (!req.user.artistId || String(artistId) !== String(req.user.artistId)) {
          return res.status(StatusCodes.FORBIDDEN).json({
            success: false,
            message: "Access denied",
          });
        }
      }

      const { startDate, endDate, limit } = req.query;
      const stats = await analyticsService.getArtistStats(artistId, {
        startDate,
        endDate,
        limit: limit ? parseInt(limit, 10) : 30,
      });

      return res.status(StatusCodes.OK).json({ success: true, data: stats });
    } catch (err) {
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message,
      });
    }
  },

  /**
   * Helper to resolve artistId based on role and request
   */
  resolveArtistId(req) {
    const userRole = req.user?.role;
    const isAdmin = Array.isArray(userRole) ? userRole.includes("admin") : userRole === "admin";
    if (isAdmin && req.query.artistId) {
      return req.query.artistId;
    }
    return req.user?.artistId || null;
  },

  /**
   * GET /api/v1/analytics/artist/overview
   */
  async getArtistOverview(req, res) {
    try {
      const artistId = analyticsController.resolveArtistId(req);
      if (!artistId) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "No artist profile associated with this account or artistId missing",
        });
      }

      const data = await analyticsService.getArtistOverview(artistId, req.query);
      return res.status(StatusCodes.OK).json({ success: true, data });
    } catch (err) {
      console.error("[AnalyticsController] getArtistOverview error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message || "Failed to load artist overview",
      });
    }
  },

  /**
   * GET /api/v1/analytics/artist/timeseries
   */
  async getArtistTimeseries(req, res) {
    try {
      const artistId = analyticsController.resolveArtistId(req);
      if (!artistId) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "No artist profile associated with this account or artistId missing",
        });
      }

      const data = await analyticsService.getArtistTimeseries(artistId, req.query);
      return res.status(StatusCodes.OK).json({ success: true, data });
    } catch (err) {
      console.error("[AnalyticsController] getArtistTimeseries error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message || "Failed to load artist timeseries",
      });
    }
  },

  /**
   * GET /api/v1/analytics/artist/top-songs
   */
  async getArtistTopSongs(req, res) {
    try {
      const artistId = analyticsController.resolveArtistId(req);
      if (!artistId) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "No artist profile associated with this account or artistId missing",
        });
      }

      const data = await analyticsService.getArtistTopSongs(artistId, req.query);
      return res.status(StatusCodes.OK).json({ success: true, data });
    } catch (err) {
      console.error("[AnalyticsController] getArtistTopSongs error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message || "Failed to load top songs",
      });
    }
  },

  /**
   * GET /api/v1/analytics/admin/overview
   */
  async getAdminOverview(req, res) {
    try {
      const data = await analyticsService.getAdminOverview(req.query);
      return res.status(StatusCodes.OK).json({ success: true, data });
    } catch (err) {
      console.error("[AnalyticsController] getAdminOverview error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message || "Failed to load admin overview",
      });
    }
  },

  /**
   * GET /api/v1/analytics/admin/artists-summary
   */
  async getAdminArtistsSummary(req, res) {
    try {
      const data = await analyticsService.getAdminArtistsSummary(req.query);
      return res.status(StatusCodes.OK).json({ success: true, data });
    } catch (err) {
      console.error("[AnalyticsController] getAdminArtistsSummary error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message || "Failed to load artists summary",
      });
    }
  },

  /**
   * GET /api/v1/analytics/admin/timeseries
   */
  async getAdminTimeseries(req, res) {
    try {
      const data = await analyticsService.getAdminTimeseries(req.query);
      return res.status(StatusCodes.OK).json({ success: true, data });
    } catch (err) {
      console.error("[AnalyticsController] getAdminTimeseries error:", err);
      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: err.message || "Failed to load admin timeseries",
      });
    }
  },
};

export default analyticsController;
