import express from "express";
import controller from "../../controllers/crm/contentAutomation.js";
import { requirePermission } from "../../middleware/permissions.js";

// Mounted at /v1/crm/content-automation. Settings and encrypted provider
// credentials for the automated blog-draft pipeline (docs/CONTENT_AUTOMATION.md).
const router = express.Router();
router.get("/settings", ...requirePermission("settings.read"), controller.get);
router.get("/jobs", ...requirePermission("settings.read"), controller.jobs);
router.get(
  "/jobs/:key",
  ...requirePermission("settings.read"),
  controller.jobDetail,
);
// Phase 6 staff actions; each is conditional on the status the CRM saw.
router.post(
  "/jobs/:key/retry",
  ...requirePermission("settings.manage"),
  controller.retryJob,
);
router.post(
  "/jobs/:key/skip",
  ...requirePermission("settings.manage"),
  controller.skipJob,
);
router.post(
  "/jobs/:key/run-now",
  ...requirePermission("settings.manage"),
  controller.runJobNow,
);
router.post(
  "/run/:name",
  ...requirePermission("settings.manage"),
  controller.runScheduled,
);
// Claude banners for existing drafts that have no title image.
router.get(
  "/banners/candidates",
  ...requirePermission("settings.read"),
  controller.bannerCandidates,
);
router.post(
  "/banners",
  ...requirePermission("settings.manage"),
  controller.requestBanners,
);
// Image studio: Generate (Claude concept -> GPT Image -> logo -> Instagram
// draft), the queue, and requeue. Retry / cancel / run now use /jobs/:key.
router.get(
  "/studio",
  ...requirePermission("settings.read"),
  controller.studioJobs,
);
router.post(
  "/studio",
  ...requirePermission("settings.manage"),
  controller.studioGenerate,
);
router.post(
  "/studio/:key/requeue",
  ...requirePermission("settings.manage"),
  controller.studioRequeue,
);
// Paid image generation (OpenAI GPT Image 2.6): status, estimate, ledger.
router.get(
  "/images",
  ...requirePermission("settings.read"),
  controller.imageStatus,
);
router.get(
  "/images/estimate",
  ...requirePermission("settings.read"),
  controller.imageEstimate,
);
router.post(
  "/images/budget/reconcile",
  ...requirePermission("settings.manage"),
  controller.reconcileImages,
);
router.post(
  "/images/:key/resolve",
  ...requirePermission("settings.manage"),
  controller.resolveImage,
);
router.put(
  "/settings",
  ...requirePermission("settings.manage"),
  controller.update,
);
router.put(
  "/secrets/:name",
  ...requirePermission("settings.manage"),
  controller.setSecret,
);
router.delete(
  "/secrets/:name",
  ...requirePermission("settings.manage"),
  controller.removeSecret,
);
router.post(
  "/providers/:provider/test",
  ...requirePermission("settings.manage"),
  controller.testProvider,
);

export default router;
