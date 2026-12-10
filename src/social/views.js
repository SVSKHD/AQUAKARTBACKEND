import { DEFAULT_REEL_CONFIG } from "./reels/settings.js";

// Read-only views of a social post's Reel and publish schedule, shared by
// socialTools (post views and approval checks), the Reel service and the
// publish scheduler. No imports from those modules (no import cycles).

const iso = (value) => (value ? new Date(value).toISOString() : null);

// Is the stored video the one for the current settings?
export const reelVideoReady = (post) =>
  post?.format === "reel" &&
  post.reel?.render?.status === "ready" &&
  Boolean(post.reel.render.video?.url) &&
  post.reel.render.configHash === post.reel.configHash;

export const reelView = (post, audio = null) => {
  if (post?.format !== "reel" || !post.reel) return null;
  const render = post.reel.render || {};
  const current = render.configHash === post.reel.configHash;
  const video = current && render.status === "ready" ? render.video : null;
  return {
    config: post.reel.config || { ...DEFAULT_REEL_CONFIG },
    configHash: post.reel.configHash || null,
    configuredAt: iso(post.reel.configuredAt),
    audio: audio || null,
    render: {
      status: current ? render.status || null : "queued",
      attempts: render.attempts || 0,
      queuedAt: iso(render.queuedAt),
      startedAt: iso(render.startedAt),
      finishedAt: iso(render.finishedAt),
      error: render.error?.code
        ? { code: render.error.code, message: render.error.message }
        : null,
    },
    video: video
      ? {
          url: video.url,
          bytes: video.bytes ?? null,
          durationSec: video.durationSec ?? null,
          width: video.width ?? null,
          height: video.height ?? null,
          fps: video.fps ?? null,
          videoCodec: video.videoCodec || null,
          audioCodec: video.audioCodec || null,
          audioSampleRate: video.audioSampleRate ?? null,
          renderedAt: iso(video.renderedAt),
        }
      : null,
    ready: reelVideoReady(post),
  };
};

export const scheduleView = (post) => {
  const s = post?.publishSchedule;
  if (!s?.state) return null;
  return {
    state: s.state,
    mode: s.mode || null,
    at: iso(s.at),
    by: s.by ? String(s.by) : null,
    setAt: iso(s.setAt),
    attempts: s.attempts || 0,
    nextAttemptAt: s.state === "scheduled" ? iso(s.nextAttemptAt) : null,
    finishedAt: iso(s.finishedAt),
    lastError: s.lastError?.code
      ? {
          code: s.lastError.code,
          message: s.lastError.message,
          at: iso(s.lastError.at),
        }
      : null,
    note: s.note || null,
  };
};

// Why a post can't be published yet (empty when it can), from its view.
export const publishBlockers = (view, { instagramConfigured }) => {
  const blockers = [];
  if (view.status !== "approved")
    blockers.push({
      code: "SOCIAL_POST_NOT_APPROVED",
      message: "Approve the post first",
    });
  if (!view.platforms?.includes("instagram"))
    blockers.push({
      code: "PLATFORM_NOT_SUPPORTED",
      message: "Only Instagram can be published",
    });
  if (!instagramConfigured)
    blockers.push({
      code: "INSTAGRAM_NOT_CONFIGURED",
      message: "Instagram publishing is not set up on the server",
    });
  if (view.format === "reel" && !view.reel?.ready)
    blockers.push({
      code: "REEL_NOT_READY",
      message: "The video isn't rendered and checked yet",
    });
  for (const problem of view.checks?.problems || [])
    if (problem.check !== "video")
      blockers.push({
        code: "SOCIAL_POST_NOT_READY",
        message: problem.message,
      });
  return blockers;
};
