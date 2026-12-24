import {
  DEFAULT_PROFILE,
  DEFAULT_REEL_CONFIG,
  audioModeOf,
} from "./reels/settings.js";
import { errorView } from "../services/mcp/metaErrors.js";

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
    // Slide Reels: the mode, the cover frame Instagram shows (after the
    // first slide's text has appeared), whether the other mode is
    // available and whether a slide can get a new paid photo.
    mode: post.reel.config?.mode === "slides" ? "slides" : "single",
    coverOffsetMs: post.reel.coverOffsetMs ?? null,
    slidesAvailable:
      post.reel.config?.mode === "slides" ||
      Boolean(post.reel.slidesConfig?.slides?.length),
    slidePhotos: Boolean(post.campaign?.slideDirection?.subjects?.length),
    autoAudio: Boolean(post.reel.autoAudio),
    audioMode: audioModeOf(post.reel),
    audioNote: post.reel.audioNote || null,
    shareToFeed: post.reel.shareToFeed !== false,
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
      profile: render.profile || DEFAULT_PROFILE,
      queuedAt: iso(render.queuedAt),
      nextAttemptAt:
        render.status === "queued" ? iso(render.nextAttemptAt) : null,
      startedAt: iso(render.startedAt),
      finishedAt: iso(render.finishedAt),
      error: errorView(render.error),
      // Aureon Music: mixed (with the track and licence) or silent (why).
      music:
        current && render.music?.state
          ? {
              provider: render.music.provider || "aureon",
              state: render.music.state,
              selection: render.music.selection || null,
              track: render.music.track || null,
              startSec: render.music.startSec ?? null,
              reasons: render.music.reasons || [],
              step: render.music.step || null,
              code: render.music.code || null,
              aureonCode: render.music.aureonCode || null,
              message: render.music.message || null,
              problems: render.music.problems || [],
              finishedAt: iso(render.music.finishedAt),
            }
          : null,
      validation: render.validation?.checkedAt
        ? {
            profile: render.validation.profile || null,
            ok: Boolean(render.validation.ok),
            problems: render.validation.problems || [],
            checkedAt: iso(render.validation.checkedAt),
          }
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
          profile: video.profile || null,
          videoProfile: video.videoProfile || null,
          videoLevel: video.videoLevel ?? null,
          videoBitRate: video.videoBitRate ?? null,
          maxKeyframeGapSec: video.maxKeyframeGapSec ?? null,
          audioProfile: video.audioProfile || null,
          audioChannels: video.audioChannels ?? null,
          audioBitRate: video.audioBitRate ?? null,
          hasAudio:
            typeof video.hasAudio === "boolean"
              ? video.hasAudio
              : Boolean(video.audioCodec),
          renderedAt: iso(video.renderedAt),
        }
      : null,
    // A finished video imported through MCP (never rendered here).
    external: post.reel.external?.sourceSha256
      ? {
          uploadId: post.reel.external.uploadId
            ? String(post.reel.external.uploadId)
            : null,
          sourceSha256: post.reel.external.sourceSha256,
          category: post.reel.external.category || null,
          language: post.reel.external.language || null,
          client: post.reel.external.client || null,
          importedAt: iso(post.reel.external.importedAt),
          replacedAt: iso(post.reel.external.replacedAt),
          // copy | transcode | none (silent)
          audio: post.reel.external.audio || null,
          branding: post.reel.external.branding || null,
          source: post.reel.external.source || null,
          preBranded: post.reel.external.preBranded === true,
          // The CRM overlay (official logo + aquakart.co.in). enabled: on
          // the video in use (which is the preview and what is published).
          // available: both versions exist, so it can be switched.
          overlay: overlayView(post.reel.external, post.reel.render?.video),
          variants: post.reel.external.variants
            ? {
                original: variantView(post.reel.external.variants.original),
                plain: variantView(post.reel.external.variants.plain),
                branded: variantView(post.reel.external.variants.branded),
                keptAsUploaded: Boolean(
                  post.reel.external.variants.original?.publicId &&
                  post.reel.external.variants.original.publicId ===
                    post.reel.external.variants.plain?.publicId,
                ),
              }
            : null,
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
    lastError: errorView(s.lastError),
    note: s.note || null,
    // Planned by automatic publishing (not by a person in the CRM).
    auto: s.auto === true,
    client: s.client || null,
  };
};

// The overlay switch of an imported Reel. Imports from before the switch
// have only the branded version: enabled, not available.
const overlayView = (external, video) => {
  const variants = external?.variants || {};
  const usingBranded = variants.branded?.publicId
    ? variants.branded.publicId === video?.publicId
    : !variants.plain?.publicId;
  return {
    enabled: usingBranded,
    available: Boolean(variants.plain?.url && variants.branded?.url),
    error: external?.overlay?.error?.code
      ? {
          variant: external.overlay.error.variant || null,
          code: external.overlay.error.code,
          message: external.overlay.error.message || null,
        }
      : null,
    changedAt: external?.overlay?.changedAt
      ? new Date(external.overlay.changedAt).toISOString()
      : null,
  };
};

// The stored versions of an imported Reel, without storage ids.
const variantView = (variant) =>
  variant?.url
    ? {
        url: variant.url,
        bytes: variant.bytes ?? null,
        width: variant.width ?? null,
        height: variant.height ?? null,
        durationSec: variant.durationSec ?? null,
        hasAudio: Boolean(variant.hasAudio),
        publishable: variant.publishable !== false,
      }
    : null;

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
    lastError: errorView(s.lastError),
  };
};

// Should this post also go to Threads when it is published? The post's tick
// wins; without one, Blog Automation → Settings (default off).
export const threadsWanted = (post, settings) =>
  typeof post?.threadsOnPublish === "boolean"
    ? post.threadsOnPublish
    : settings?.social?.threads?.crossPost === true;

export const threadsView = (post) => {
  const t = post?.threads;
  if (!t?.state) return null;
  return {
    state: t.state,
    skippedReason: t.skippedReason || null,
    attempts: t.attempts || 0,
    nextAttemptAt: t.state === "pending" ? iso(t.nextAttemptAt) : null,
    mediaType: t.mediaType || null,
    text: t.text || null,
    textShortened: Boolean(t.textShortened),
    mediaId: t.mediaId || null,
    permalink: t.permalink || null,
    publishedAt: iso(t.publishedAt),
    verifiedAt: iso(t.verifiedAt),
    lastError: errorView(t.lastError),
  };
};

// Should this post also go to YouTube? The post's tick wins; without one,
// its platforms list (youtube in it). Only Reels (videos).
export const youtubeWanted = (post) =>
  post?.format === "reel" &&
  (typeof post?.youtubeOnPublish === "boolean"
    ? post.youtubeOnPublish
    : (post?.platforms || []).includes("youtube"));

// Does the Instagram publish apply? Posts listing only Threads / YouTube
// skip it (older posts, Facebook-only ones included, still publish there).
export const instagramWanted = (post) => {
  const platforms = post?.platforms || ["instagram"];
  if (platforms.includes("instagram")) return true;
  return !platforms.some((p) => p === "threads" || p === "youtube");
};

export const youtubeView = (post) => {
  const y = post?.youtube;
  if (!y?.state) return null;
  // Never the upload session URL.
  return {
    state: y.state,
    skippedReason: y.skippedReason || null,
    attempts: y.attempts || 0,
    nextAttemptAt: ["pending", "processing"].includes(y.state)
      ? iso(y.nextAttemptAt)
      : null,
    videoId: y.videoId || null,
    url: y.url || null,
    channelId: y.channelId || null,
    privacy: y.privacy || y.meta?.privacy || null,
    uploadStatus: y.uploadStatus || null,
    processingStatus: y.processingStatus || null,
    uploadedAt: iso(y.uploadedAt),
    publishedAt: iso(y.publishedAt),
    verifiedAt: iso(y.verifiedAt),
    lastError: errorView(y.lastError),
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
    threadsMediaId: c.threadsMediaId || null,
    threadsPermalink: c.threadsPermalink || null,
    audio: c.audio?.audioId ? { ...c.audio } : null,
  };
};

// One word for where a post is on its way to Instagram (V3 M1), from its
// view. Distinguishes:
//   rendering  - the Reel's video is being made or waits for its turn
//   queued     - "Publish now" accepted; the server will post it shortly
//   scheduled  - waits for the time a person picked
//   processing - Instagram is processing the media (container)
//   publishing - being posted / verified right now
//   verified   - published and confirmed on Instagram
//   uncertain  - Instagram may have posted it; being checked, don't repost
//   failed     - the last try didn't post it (see the error)
//   null       - none of these (draft, approved and idle, ...)
export const publishStateOf = (view) => {
  const ig = view?.publishing?.instagram;
  if (view?.status === "published") return "verified";
  if (view?.status === "publishing")
    return ig?.step === "processing" ? "processing" : "publishing";
  const schedule = view?.publishSchedule;
  if (schedule?.state === "publishing") return "publishing";
  if (ig?.status === "failed" && ig.outcome === "uncertain") return "uncertain";
  if (schedule?.state === "scheduled")
    return schedule.mode === "now" ? "queued" : "scheduled";
  if (
    view?.format === "reel" &&
    ["queued", "rendering"].includes(view.reel?.render?.status)
  )
    return "rendering";
  if (ig?.status === "failed" || schedule?.state === "failed") return "failed";
  return null;
};

// Why a post can't be published yet (empty when it can), from its view.
// allowSilentPublish (on by default): a Reel without audio is publishable
// unless an administrator switched silent Reels off (Blog Automation →
// Settings). Callers must pass the real setting.
export const publishBlockers = (
  view,
  { instagramConfigured, allowSilentPublish = true },
) => {
  const blockers = [];
  if (view.status !== "approved")
    blockers.push({
      code: "SOCIAL_POST_NOT_APPROVED",
      message: "Approve the post first",
    });
  // A Reel for Threads / YouTube only skips Instagram.
  const toInstagram = instagramWanted(view);
  if (toInstagram && !view.platforms?.includes("instagram"))
    blockers.push({
      code: "PLATFORM_NOT_SUPPORTED",
      message: "Only Instagram can be published",
    });
  if (!toInstagram && view.format !== "reel")
    blockers.push({
      code: "PLATFORM_NOT_SUPPORTED",
      message: "Only a Reel can go to Threads / YouTube without Instagram",
    });
  if (toInstagram && !instagramConfigured)
    blockers.push({
      code: "INSTAGRAM_NOT_CONFIGURED",
      message: "Instagram publishing is not set up on the server",
    });
  // Slide Reels never wait for audio: they publish with or without it.
  const slides = view.reel?.config?.mode === "slides";
  // An imported video carries its own soundtrack (or is meant silent).
  const external = Boolean(view.reel?.external);
  if (
    view.format === "reel" &&
    !slides &&
    !(external && view.reel?.video?.hasAudio) &&
    !view.reel?.config?.audio?.audioId &&
    !allowSilentPublish
  )
    blockers.push({
      code: "AUDIO_REQUIRED",
      message:
        "Pick audio for the Reel: silent Reels are switched off in Blog Automation → Settings",
    });
  if (view.format === "reel" && !slides && view.reel?.audio?.missing)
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
