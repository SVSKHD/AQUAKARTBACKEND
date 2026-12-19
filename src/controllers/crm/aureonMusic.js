import { aureonStatus } from "../../content/providers/aureon.js";
import {
  licenceSummary,
  musicSettingsOf,
  recommendBrief,
  usableTrack,
} from "../../social/reels/music.js";

// AQUACRM Audio Library → Aureon Music: connection status, browsing,
// search, previews (signed links proxied by the backend) and suggestions
// for a post. Read-only on Aureon; the API key and Cloudflare token are
// used here only and never returned. Mounted at
// /v1/crm/social-posts/audio/aureon.

const STATUS = {
  NOT_CONFIGURED: 503,
  AUTH: 502,
  FORBIDDEN: 502,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID: 422,
  RATE_LIMITED: 429,
  UNAVAILABLE: 503,
  TIMEOUT: 504,
  NETWORK: 502,
  BAD_RESPONSE: 502,
};

const str = (value, max = 100) =>
  typeof value === "string" && value.trim()
    ? value.trim().slice(0, max)
    : undefined;
const numQ = (value, min, max) => {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};

// What the CRM needs of a TrackOut (no storage paths, hashes or owner data).
export const trackView = (track, previewUrl) => ({
  trackId: track.id,
  title: track.title,
  artist: track.artist || null,
  provider: track.provider || null,
  genre: track.genre || null,
  moods: (track.moods || []).slice(0, 8),
  categories: (track.categories || []).slice(0, 8),
  tags: (track.tags || []).slice(0, 12),
  instrumental: track.instrumental ?? null,
  bpm: track.bpm ?? null,
  energy: track.energy ?? null,
  durationSec: track.duration_ms ? track.duration_ms / 1000 : null,
  segments: (track.segments || []).slice(0, 5).map((s) => ({
    startSec: s.start_ms / 1000,
    endSec: s.end_ms / 1000,
    label: s.label || null,
  })),
  status: track.status || null,
  usable: usableTrack(track),
  licence: {
    ...licenceSummary(track),
    eligible: track.licence?.eligible_for_commercial_use !== false,
    problems: (track.licence?.problems || []).slice(0, 5),
  },
  usageCount: track.usage_count ?? null,
  lastUsedAt: track.last_used_at || null,
  previewUrl: previewUrl ? previewUrl(track.id) : null,
});

export const createAureonMusicController = ({ getServices, log = console }) => {
  const respond = (fn) => async (req, res) => {
    try {
      const services = await getServices();
      return res.json({ success: true, ...(await fn(req, services)) });
    } catch (error) {
      const code = error?.code || "INTERNAL_ERROR";
      if (error?.name !== "AureonError" && !error?.details)
        log.error?.("Aureon Music request failed:", error?.message);
      return res.status(STATUS[code] || error?.status || 500).json({
        success: false,
        code: error?.name === "AureonError" ? `AUREON_${code}` : code,
        message:
          error?.name === "AureonError" || error?.code
            ? error.message
            : "Aureon Music request failed",
        ...(error?.aureonCode
          ? { details: { aureonCode: error.aureonCode } }
          : {}),
        ...(error?.retryable !== undefined
          ? { retryable: Boolean(error.retryable) }
          : {}),
      });
    }
  };

  return {
    // Connection health, track count and the music settings. Never fails
    // for Aureon problems: they come back as ok:false with the reason.
    status: respond(async (_req, { aureonMusic, getSettings }) => {
      const settings = musicSettingsOf(await getSettings().catch(() => ({})));
      const status = await aureonStatus(aureonMusic);
      return {
        aureon: {
          ...status,
          checkedAt: new Date().toISOString(),
        },
        settings,
        // Aureon picks music for new automatic Reels.
        active: status.configured && settings.provider === "aureon",
      };
    }),

    categories: respond(async (_req, { aureonMusic }) => {
      const answer = await aureonMusic.categories();
      return {
        categories: (answer?.items || []).map((c) => ({
          id: c.id,
          label: c.label,
          trackCount: c.track_count ?? 0,
        })),
      };
    }),

    tracks: respond(async (req, { aureonMusic, aureonPreviewUrl }) => {
      const q = req.query;
      const page = await aureonMusic.tracks({
        q: str(q.q, 200),
        category: str(q.category),
        mood: str(q.mood),
        genre: str(q.genre),
        instrumental:
          q.instrumental === "true"
            ? true
            : q.instrumental === "false"
              ? false
              : undefined,
        // Aquakart only ever uses commercially cleared tracks.
        commercial_only: true,
        min_duration_s: numQ(q.minDurationSec, 0, 3600),
        max_duration_s: numQ(q.maxDurationSec, 0, 3600),
        max_energy: numQ(q.maxEnergy, 0, 1),
        min_energy: numQ(q.minEnergy, 0, 1),
        sort: [
          "created",
          "title",
          "duration",
          "bpm",
          "energy",
          "usage",
        ].includes(q.sort)
          ? q.sort
          : undefined,
        order: q.order === "asc" || q.order === "desc" ? q.order : undefined,
        page: numQ(q.page, 1, 1000) ?? 1,
        page_size: numQ(q.pageSize, 1, 50) ?? 20,
      });
      return {
        tracks: (page?.items || []).map((t) => trackView(t, aureonPreviewUrl)),
        total: page?.total ?? 0,
        page: page?.page ?? 1,
        pageSize: page?.page_size ?? 20,
      };
    }),

    track: respond(async (req, { aureonMusic, aureonPreviewUrl }) => ({
      track: trackView(
        await aureonMusic.track(String(req.params.trackId || "")),
        aureonPreviewUrl,
      ),
    })),

    // Suggestions for a post (Reel editor): Aureon's recommender with the
    // post's topic, caption, mood and the video length. No render, no cost.
    recommend: respond(async (req, services) => {
      const { aureonMusic, aureonPreviewUrl, getSettings, findPost } = services;
      const body = req.body || {};
      const settings = musicSettingsOf(await getSettings().catch(() => ({})));
      let post = { title: str(body.topic, 300) || "Aquakart", caption: "" };
      if (body.postId) {
        const found = await Promise.resolve(
          findPost?.(String(body.postId)),
        ).catch(() => null);
        if (found) post = found;
      }
      const answer = await aureonMusic.recommend(
        recommendBrief(post, {
          durationSec: numQ(body.durationSec, 1, 600) ?? 10,
          mood: str(body.mood),
          brandTone: settings.brandTone,
        }),
      );
      return {
        recommendations: (answer?.items || []).map((item) => ({
          rank: item.rank,
          score: item.score,
          reasons: (item.reasons || []).slice(0, 5),
          segment: item.segment
            ? {
                startSec: item.segment.start_ms / 1000,
                endSec: item.segment.end_ms / 1000,
                label: item.segment.label || null,
              }
            : null,
          track: trackView(item.track, aureonPreviewUrl),
        })),
        inferredMoods: answer?.inferred_moods || [],
        inferredCategories: answer?.inferred_categories || [],
        strategy: answer?.strategy || null,
      };
    }),
  };
};
