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
    autoAudio: Boolean(post.reel.autoAudio),
    audioPick: post.reel.audioPick?.pickedAt
      ? {
          reasons: post.reel.audioPick.reasons || [],
          pickedAt: iso(post.reel.audioPick.pickedAt),
        }
      : null,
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
          audioMaxDb: video.audioMaxDb ?? null,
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

// Should this post also go to the Story when it is published? The post's
// tick wins; without one, Blog Automation → Settings (default on).
export const storyWanted = (post, settings) =>
  typeof post?.storyOnPublish === "boolean"
    ? post.storyOnPublish
    : settings?.social?.reels?.publishStory !== false;

export const storyView = (post) => {
  const s = post?.story;
  if (!s?.state) return null;
  return {
    state: s.state,
    attempts: s.attempts || 0,
    nextAttemptAt: s.state === "pending" ? iso(s.nextAttemptAt) : null,
    mediaId: s.mediaId || null,
    publishedAt: iso(s.publishedAt),
    verifiedAt: iso(s.verifiedAt),
    lastError: s.lastError?.code
      ? {
          code: s.lastError.code,
          message: s.lastError.message,
          at: iso(s.lastError.at),
        }
      : null,
  };
};

export const seoView = (post) => {
  const s = post?.seo;
  if (!s?.status) return null;
  return {
    status: s.status,
    source: s.source || null,
    researchedAt: iso(s.researchedAt),
    topic: s.topic || "",
    keywords: s.keywords || [],
    hashtags: (s.hashtags || []).map((h) => ({
      tag: h.tag,
      score: h.score ?? 0,
      posts: h.posts ?? 0,
      sources: h.sources || [],
    })),
    references: (s.references || []).map((r) => ({
      kind: r.kind,
      account: r.account || null,
      hashtag: r.hashtag || null,
      permalink: r.permalink || null,
      mediaType: r.mediaType || null,
      likeCount: r.likeCount ?? null,
      commentsCount: r.commentsCount ?? null,
      timestamp: iso(r.timestamp),
    })),
    suggestedCaption: s.suggestedCaption || "",
    notes: s.notes || [],
    error: s.error?.code
      ? { code: s.error.code, message: s.error.message }
      : null,
  };
};

export const cleanupView = (post) => {
  const c = post?.cleanup;
  if (!c?.state) return null;
  return {
    state: c.state,
    attempts: c.attempts || 0,
    finishedAt: iso(c.finishedAt),
    bytesRecovered: c.bytesRecovered || 0,
    deleted: (c.deleted || []).length,
    kept: (c.kept || []).map((k) => ({
      publicId: k.publicId,
      reason: k.reason,
    })),
    lastError: c.lastError?.code
      ? { code: c.lastError.code, message: c.lastError.message }
      : null,
  };
};

export const campaignView = (post) => {
  const c = post?.campaign;
  if (!c) return null;
  return {
    slot: c.slot || null,
    topic: c.topic || null,
    blogTitle: c.blogTitle || null,
    approvedAt: iso(c.approvedAt),
    reelMediaId: c.reelMediaId || null,
    reelPermalink: c.reelPermalink || null,
    storyMediaId: c.storyMediaId || null,
    audio: c.audio?.audioId ? { ...c.audio } : null,
  };
};

// Why a post can't be published yet (empty when it can), from its view.
// allowSilentPublish: a Reel without audio is only publishable when an
// administrator switched silent Reels on (Blog Automation → Settings).
export const publishBlockers = (
  view,
  { instagramConfigured, allowSilentPublish = false },
) => {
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
  if (
    view.format === "reel" &&
    !view.reel?.config?.audio?.audioId &&
    !allowSilentPublish
  )
    blockers.push({
      code: "AUDIO_REQUIRED",
      message: "Pick audio for the Reel (silent Reels are switched off)",
    });
  if (view.format === "reel" && view.reel?.audio?.missing)
    blockers.push({
      code: "AUDIO_UNAVAILABLE",
      message: "The Reel's audio was removed from the library; pick another",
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
