import express from "express";
import { requirePermission } from "../../middleware/permissions.js";
import { createSocialPostController } from "../../controllers/crm/socialPosts.js";
import { createSocialReelController } from "../../controllers/crm/socialReels.js";
import { createAureonMusicController } from "../../controllers/crm/aureonMusic.js";
import { createPublishingHistoryController } from "../../controllers/crm/publishingHistory.js";
import { mcpServices } from "../mcp.js";
import { createSocialOriginResolver } from "../../content/socialOrigin.js";

// AQUACRM social post review. Mounted at /v1/crm/social-posts.
// Approve/reject need social.review; publishing an approved post (now or
// scheduled) also needs instagram.publish. MCP clients can never reach
// approve. Reels: Audio Library and Reel settings need social.manage.

const lazySocialServices = async () =>
  (await import("../../social/index.js")).socialServices();
const lazyDecorate = async (views) =>
  (await lazySocialServices()).decorate(views);

export const createSocialPostRouter = (
  socialTools,
  resolveOrigins = createSocialOriginResolver(),
  {
    getServices = lazySocialServices,
    decorate = lazyDecorate,
    publishingHistory = createPublishingHistoryController(),
  } = {},
) => {
  const router = express.Router();
  const controller = createSocialPostController({
    socialTools,
    resolveOrigins,
    decorate,
    // Picture posts' "Publish to Instagram": queue the Story (when ticked)
    // and the cleanup, same as scheduled publishing.
    afterPublish: async (postId) =>
      (await getServices()).afterPublished(postId),
  });
  const reels = createSocialReelController({ getServices, resolveOrigins });

  router.get("/", ...requirePermission("social.read"), controller.list);

  // Publishing history (before "/:id" so it isn't read as a post id).
  router.get(
    "/publishing-history",
    ...requirePermission("social.read"),
    publishingHistory.list,
  );

  // Aureon Music (licensed music API; the key stays on the server).
  const aureonMusic = createAureonMusicController({ getServices });
  router.get(
    "/audio/aureon/status",
    ...requirePermission("social.read"),
    aureonMusic.status,
  );
  router.get(
    "/audio/aureon/categories",
    ...requirePermission("social.read"),
    aureonMusic.categories,
  );
  router.get(
    "/audio/aureon/tracks",
    ...requirePermission("social.read"),
    aureonMusic.tracks,
  );
  router.get(
    "/audio/aureon/tracks/:trackId",
    ...requirePermission("social.read"),
    aureonMusic.track,
  );
  router.post(
    "/audio/aureon/recommend",
    ...requirePermission("social.read"),
    aureonMusic.recommend,
  );

  // Audio Library (before "/:id" so "audio" isn't read as a post id).
  router.get("/audio", ...requirePermission("social.read"), reels.audioList);
  router.post(
    "/audio/uploads",
    ...requirePermission("social.manage"),
    reels.audioUploadSignature,
  );
  router.post(
    "/audio",
    ...requirePermission("social.manage"),
    reels.audioRegister,
  );
  router.post(
    "/audio/import",
    ...requirePermission("social.manage"),
    reels.audioImport,
  );
  router.get(
    "/audio/recommendations",
    ...requirePermission("social.read"),
    reels.audioRecommend,
  );
  router.get(
    "/audio/health",
    ...requirePermission("social.read"),
    reels.audioHealth,
  );
  router.post(
    "/audio/migrate",
    ...requirePermission("social.manage"),
    reels.audioMigrate,
  );
  router.post(
    "/audio/release-cloudinary",
    ...requirePermission("social.manage"),
    reels.audioReleaseCloudinary,
  );
  router.patch(
    "/audio/:audioId",
    ...requirePermission("social.manage"),
    reels.audioUpdate,
  );
  router.delete(
    "/audio/:audioId",
    ...requirePermission("social.manage"),
    reels.audioRemove,
  );

  router.get("/:id", ...requirePermission("social.read"), controller.get);
  router.patch(
    "/:id",
    ...requirePermission("social.manage"),
    controller.update,
  );
  router.post(
    "/:id/approve",
    ...requirePermission("social.review"),
    controller.approve,
  );
  router.post(
    "/:id/reject",
    ...requirePermission("social.review"),
    controller.reject,
  );
  // Only rejected posts; published posts are never deleted.
  router.delete(
    "/:id",
    ...requirePermission("social.review"),
    controller.remove,
  );
  router.post(
    "/:id/publish",
    ...requirePermission("social.review", "instagram.publish"),
    controller.publish,
  );

  // Reel: settings (queues the video), render again, back to a picture.
  router.put(
    "/:id/reel",
    ...requirePermission("social.manage"),
    reels.saveReel,
  );
  // Slide Reels: preview edited slides (no save), a new picture for one
  // slide (detail / reuse are free; photo is one paid picture), and the
  // single picture ⇄ slides switch. Text, order and transition edits are
  // saved with PUT /:id/reel (config.mode "slides").
  router.post(
    "/:id/reel/slides/preview",
    ...requirePermission("social.manage"),
    reels.previewSlides,
  );
  router.post(
    "/:id/reel/slides/:slideId/art",
    ...requirePermission("social.manage"),
    reels.slideArt,
  );
  router.put(
    "/:id/reel/mode",
    ...requirePermission("social.manage"),
    reels.reelMode,
  );
  // Imported Reels: branding overlay on/off ({ enabled, expectedRevision }).
  router.put(
    "/:id/reel/overlay",
    ...requirePermission("social.manage"),
    reels.reelOverlay,
  );
  // Automatic publishing → manual approval (cancels the automatic publish).
  router.post(
    "/:id/publish-mode/manual",
    ...requirePermission("social.review"),
    reels.manualPublishing,
  );
  router.post(
    "/:id/reel/render",
    ...requirePermission("social.manage"),
    reels.rerender,
  );
  router.delete(
    "/:id/reel",
    ...requirePermission("social.manage"),
    reels.removeReel,
  );
  router.post(
    "/:id/picture",
    ...requirePermission("social.manage"),
    reels.usePicture,
  );

  // Social SEO research (saved on the post; the caption is only changed
  // when staff save it) and a retry of a failed/uncertain Story.
  router.post(
    "/:id/seo",
    ...requirePermission("social.manage"),
    reels.researchSeo,
  );
  // "Also post to the Story when published" tick (true / false / null =
  // follow the setting). Only before publishing.
  router.put(
    "/:id/story-option",
    ...requirePermission("social.review"),
    reels.storyOption,
  );
  router.post(
    "/:id/story/retry",
    ...requirePermission("social.review", "instagram.publish"),
    reels.retryStory,
  );

  // Threads cross-post: the "Also post to Threads" tick (before publishing),
  // Post to Threads / Try again (after), Skip Threads (lets cleanup run).
  router.put(
    "/:id/threads-option",
    ...requirePermission("social.review"),
    reels.threadsOption,
  );
  router.post(
    "/:id/threads/retry",
    ...requirePermission("social.review", "instagram.publish"),
    reels.retryThreads,
  );
  router.post(
    "/:id/threads/skip",
    ...requirePermission("social.review", "instagram.publish"),
    reels.skipThreads,
  );

  // YouTube Shorts: tick + metadata (before the upload), Try again, Skip.
  router.put(
    "/:id/youtube",
    ...requirePermission("social.manage"),
    reels.youtubeOptions,
  );
  router.post(
    "/:id/youtube/retry",
    ...requirePermission("social.review", "instagram.publish"),
    reels.retryYoutube,
  );
  router.post(
    "/:id/youtube/skip",
    ...requirePermission("social.review", "instagram.publish"),
    reels.skipYoutube,
  );

  // Publish now (at: null) / Schedule / Reschedule / Cancel.
  router.post(
    "/:id/schedule",
    ...requirePermission("social.review", "instagram.publish"),
    reels.schedule,
  );
  router.delete(
    "/:id/schedule",
    ...requirePermission("social.review", "instagram.publish"),
    reels.cancelSchedule,
  );
  return router;
};

export default createSocialPostRouter(mcpServices.socialTools);
