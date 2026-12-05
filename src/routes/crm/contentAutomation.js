import express from "express";
import controller from "../../controllers/crm/contentAutomation.js";
import { requirePermission } from "../../middleware/permissions.js";

// Mounted at /v1/crm/content-automation. Settings and encrypted provider
// credentials for the automated blog-draft pipeline (docs/CONTENT_AUTOMATION.md).
const router = express.Router();
router.get("/settings", ...requirePermission("settings.read"), controller.get);
router.get("/jobs", ...requirePermission("settings.read"), controller.jobs);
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
