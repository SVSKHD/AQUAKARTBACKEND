import { createHash } from "node:crypto";
import { BlogToolError } from "../../services/mcp/errors.js";
import { revisionOf } from "../../services/mcp/socialTools.js";
import { normalizeReelConfig, reelConfigHash } from "./settings.js";
import { REEL_FOLDER } from "./storage.js";
import { audioView } from "./audioLibrary.js";
import { reelView, reelVideoReady } from "../views.js";

export { reelView, reelVideoReady };

// Reels for social posts: save the render settings (which queues a render
// and invalidates the previous video, approval and any schedule), render
// queued Reels one at a time (the "social-reel-render" scheduled job), and
// turn a Reel back into a picture post. Rendering never publishes.

const MAX_RENDER_ATTEMPTS = 3;
const RENDER_LEASE_MS = 15 * 60 * 1000;
const EDITABLE = ["draft", "rejected", "approved"];
const MAX_HISTORY = 40;
const RETRYABLE_RENDER = new Set([
  "STORAGE_UNAVAILABLE",
  "META_TIMEOUT",
  "DOWNLOAD_FAILED",
  "IMAGE_DOWNLOAD_FAILED",
  "RENDER_TIMEOUT",
]);

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

export const createReelService = ({
  store,
  audioLibrary,
  renderer,
  storage,
  fetchImage,
  fetchAudio,
  kickRender = async () => {},
  clock = () => new Date(),
  audit = async () => {},
  log = console,
}) => {
  const event = (status, by, note) => ({
    status,
    at: clock(),
    by: by ? String(by) : undefined,
    ...(note ? { note: String(note).slice(0, 300) } : {}),
  });
  const pushHistory = (...events) => ({
    history: { $each: events, $slice: -MAX_HISTORY },
  });

  const loadPost = async (postId) => {
    const post = await store.findSocialPost(postId);
    if (!post)
      throw new BlogToolError(
        "SOCIAL_POST_NOT_FOUND",
        "No social post with that id",
      );
    return post;
  };
  const checkRevision = (post, expectedRevision) => {
    if (expectedRevision && expectedRevision !== revisionOf(post))
      throw new BlogToolError(
        "REVISION_CONFLICT",
        "The post changed since you read it; reload and retry",
        { currentRevision: revisionOf(post) },
      );
  };
  const assertEditable = (post) => {
    if (!EDITABLE.includes(post.status))
      throw new BlogToolError(
        "SOCIAL_POST_NOT_EDITABLE",
        `A ${post.status} post can't be changed`,
        { status: post.status },
      );
    if (!post.platforms?.includes("instagram"))
      throw new BlogToolError(
        "PLATFORM_NOT_SUPPORTED",
        "Reels are for Instagram posts",
      );
    if (!post.media?.imageUrl || !post.media?.sha256)
      throw new BlogToolError("VALIDATION_FAILED", "The post has no picture");
  };

  // Fields that drop the approval and any pending schedule.
  const invalidate = (post) => ({
    status: "draft",
    ...(post.publishSchedule?.state === "scheduled"
      ? {
          "publishSchedule.state": "cancelled",
          "publishSchedule.note": "Cancelled because the post changed",
          "publishSchedule.finishedAt": clock(),
        }
      : {}),
  });

  const dropVideo = async (post, keepPublicId) => {
    const old = post?.reel?.render?.video?.publicId;
    if (old && old !== keepPublicId)
      await storage
        .destroyVideo(old)
        .catch((error) =>
          log.error?.("Reel: old video not deleted:", error?.message),
        );
  };

  const withAudio = async (post) => {
    const audioId = post?.reel?.config?.audio?.audioId;
    if (!audioId) return null;
    try {
      return audioView(await audioLibrary.load(audioId));
    } catch (_error) {
      return { audioId, title: "Removed audio", missing: true };
    }
  };

  return {
    reelView,
    withAudio,

    // Save Reel settings for a post and queue its video. Same settings as
    // the current ready/queued video → nothing changes (no new render).
    async saveReel({ postId, expectedRevision, config }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      assertEditable(post);
      const audio = config?.audio?.audioId
        ? await audioLibrary.load(config.audio.audioId).catch(() => null)
        : null;
      const normalized = normalizeReelConfig(config || {}, audio);
      const hash = reelConfigHash(normalized, {
        imageSha: post.media.sha256,
        audioSha: audio?.sha256,
      });
      const renderStatus = post.reel?.render?.status;
      if (
        post.format === "reel" &&
        post.reel?.configHash === hash &&
        post.reel?.render?.configHash === hash &&
        ["queued", "rendering", "ready"].includes(renderStatus)
      )
        return { post, unchanged: true };

      const now = clock();
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: {
            ...invalidate(post),
            format: "reel",
            "reel.config": normalized,
            "reel.configHash": hash,
            "reel.updatedBy": ctx.auth.adminUserId,
            "reel.configuredAt": now,
            "reel.render": {
              status: "queued",
              configHash: hash,
              attempts: 0,
              queuedAt: now,
            },
          },
          $push: pushHistory(
            event(
              "draft",
              ctx.auth.adminUserId,
              "reel settings changed; video queued",
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed while saving; reload and retry",
        );
      await dropVideo(post);
      await audit({
        action: "crm.social.reel.configure",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
        metadata: {
          configHash: hash,
          audioId: normalized.audio?.audioId || null,
        },
      });
      await kickRender().catch(() => {});
      return { post: updated, unchanged: false };
    },

    // Queue the same settings again after a failed render.
    async rerender({ postId, expectedRevision }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      assertEditable(post);
      if (post.format !== "reel" || !post.reel?.configHash)
        throw new BlogToolError(
          "REEL_NOT_CONFIGURED",
          "This post is not a Reel",
        );
      if (post.reel.render?.status !== "failed")
        throw new BlogToolError(
          "RENDER_NOT_FAILED",
          "Only a failed video can be rendered again; change a setting to make a new one",
          { status: post.reel.render?.status || null },
        );
      const updated = await store.updateSocialPost(
        postId,
        { "reel.render.status": "failed", updatedAt: post.updatedAt ?? null },
        {
          $set: {
            ...invalidate(post),
            "reel.render": {
              status: "queued",
              configHash: post.reel.configHash,
              attempts: 0,
              queuedAt: clock(),
            },
          },
          $push: pushHistory(
            event("draft", ctx.auth.adminUserId, "video queued again"),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await kickRender().catch(() => {});
      return { post: updated };
    },

    // Back to a picture post: the video is deleted, approval drops.
    async removeReel({ postId, expectedRevision }, ctx) {
      const post = await loadPost(postId);
      checkRevision(post, expectedRevision);
      assertEditable(post);
      if (post.format !== "reel") return { post, unchanged: true };
      const updated = await store.updateSocialPost(
        postId,
        { status: post.status, updatedAt: post.updatedAt ?? null },
        {
          $set: { ...invalidate(post), format: "image" },
          $unset: { reel: "" },
          $push: pushHistory(
            event(
              "draft",
              ctx.auth.adminUserId,
              "changed back to a picture post",
            ),
          ),
        },
      );
      if (!updated)
        throw new BlogToolError(
          "REVISION_CONFLICT",
          "The post changed; reload and retry",
        );
      await dropVideo(post);
      await audit({
        action: "crm.social.reel.remove",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "social_post",
        resourceId: postId,
      });
      return { post: updated, unchanged: false };
    },

    // One render (the scheduled job calls this; concurrency is one because
    // the job never overlaps itself and each render holds a lease).
    async renderNext() {
      const now = clock();
      const post = await store.claimReelRender(
        now,
        new Date(now.getTime() + RENDER_LEASE_MS),
        MAX_RENDER_ATTEMPTS,
      );
      if (!post) return { rendered: 0 };
      const postId = String(post._id);
      const hash = post.reel.configHash;
      const started = Date.now();
      try {
        const config = post.reel.config;
        let audio = null;
        if (config.audio?.audioId) {
          const record = await audioLibrary.load(config.audio.audioId);
          audio = { buffer: await fetchAudio(record), format: record.format };
        }
        const image = await fetchImage(post.media);
        const { buffer, summary } = await renderer.render({
          image,
          audio,
          config,
          comment: `aquakart-reel:${postId}:${hash.slice(0, 16)}`,
        });
        const stored = await storage.uploadVideo(buffer, {
          publicId: `${REEL_FOLDER}/reel_${postId}_${hash.slice(0, 16)}`,
        });
        const done = await store.updateSocialPost(
          postId,
          { "reel.configHash": hash, "reel.render.status": "rendering" },
          {
            $set: {
              "reel.render.status": "ready",
              "reel.render.finishedAt": clock(),
              "reel.render.lockedUntil": null,
              "reel.render.error": null,
              "reel.render.video": {
                publicId: stored.publicId,
                url: stored.url,
                bytes: buffer.length,
                durationSec: summary.durationSec,
                width: summary.width,
                height: summary.height,
                fps: summary.fps,
                videoCodec: summary.videoCodec,
                audioCodec: summary.audioCodec,
                audioSampleRate: summary.audioSampleRate,
                sha256: sha256(buffer),
                renderedAt: clock(),
              },
            },
          },
        );
        if (!done) {
          // Settings changed while rendering: this video is stale.
          await storage.destroyVideo(stored.publicId).catch(() => {});
          return { rendered: 0, stale: true, postId };
        }
        log.log?.(
          JSON.stringify({
            event: "social.reel.render",
            postId,
            ok: true,
            bytes: buffer.length,
            durationMs: Date.now() - started,
          }),
        );
        return { rendered: 1, postId };
      } catch (caught) {
        const code = caught?.code || "RENDER_FAILED";
        const retry =
          (RETRYABLE_RENDER.has(code) || caught?.retryable === true) &&
          (post.reel.render.attempts || 0) < MAX_RENDER_ATTEMPTS;
        await store
          .updateSocialPost(
            postId,
            { "reel.configHash": hash, "reel.render.status": "rendering" },
            {
              $set: {
                "reel.render.status": retry ? "queued" : "failed",
                "reel.render.lockedUntil": null,
                "reel.render.finishedAt": retry ? null : clock(),
                "reel.render.error": {
                  code,
                  message: String(caught?.message || "Render failed").slice(
                    0,
                    400,
                  ),
                  at: clock(),
                },
              },
            },
          )
          .catch(() => {});
        log.error?.(
          JSON.stringify({
            event: "social.reel.render",
            postId,
            ok: false,
            code,
            retry,
            durationMs: Date.now() - started,
          }),
        );
        return { rendered: 0, failed: 1, postId, code, retry };
      }
    },
  };
};
