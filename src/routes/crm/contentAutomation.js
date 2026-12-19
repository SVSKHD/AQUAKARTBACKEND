import express from "express";
import controller from "../../controllers/crm/contentAutomation.js";
import calendar from "../../controllers/crm/contentCalendar.js";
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
// Content Calendar: one read model over jobs, posts, blogs, festivals and
// the image ledger, plus projected occurrences (nothing is created by
// looking). Occurrence actions write to content_jobs, the dispatcher's queue.
router.get("/calendar", ...requirePermission("settings.read"), calendar.items);
router.get(
  "/calendar/overview",
  ...requirePermission("settings.read"),
  calendar.overview,
);
router.get(
  "/calendar/budget",
  ...requirePermission("settings.read"),
  calendar.budget,
);
router.get(
  "/calendar/forecast",
  ...requirePermission("settings.read"),
  calendar.forecast,
);
router.get(
  "/calendar/history",
  ...requirePermission("settings.read"),
  calendar.history,
);
router.get(
  "/calendar/festivals",
  ...requirePermission("settings.read"),
  calendar.festivals,
);
router.post(
  "/calendar/occurrences/skip",
  ...requirePermission("settings.manage"),
  calendar.skipOccurrence,
);
router.post(
  "/calendar/occurrences/restore",
  ...requirePermission("settings.manage"),
  calendar.restoreOccurrence,
);
router.post(
  "/calendar/occurrences/move",
  ...requirePermission("settings.manage"),
  calendar.moveOccurrence,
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
