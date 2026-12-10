import express from "express";
import { requirePermission } from "../../middleware/permissions.js";
import { createSocialPostController } from "../../controllers/crm/socialPosts.js";
import { createSocialReelController } from "../../controllers/crm/socialReels.js";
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
  { getServices = lazySocialServices, decorate = lazyDecorate } = {},
) => {
  const router = express.Router();
  const controller = createSocialPostController({
    socialTools,
    resolveOrigins,
    decorate,
  });
  const reels = createSocialReelController({ getServices, resolveOrigins });

  router.get("/", ...requirePermission("social.read"), controller.list);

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
