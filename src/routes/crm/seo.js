import express from "express";
import {
  claudeApplySeo,
  claudeFillSeo,
  createSeo,
  getSeoById,
  listSeo,
  listSeoReadiness,
  getSeoReadinessByPageKey,
  patchSeo,
  replaceSeo,
} from "../../controllers/seo.js";
import { requirePermission } from "../../middleware/permissions.js";

const router = express.Router();

router.get("/readiness", ...requirePermission("seo.read"), listSeoReadiness);
router.get(
  "/readiness/:pageKey",
  ...requirePermission("seo.read"),
  getSeoReadinessByPageKey,
);
router.get("/", ...requirePermission("seo.read"), listSeo);
router.get("/:id", ...requirePermission("seo.read"), getSeoById);
router.post("/", ...requirePermission("seo.manage"), createSeo);
// Claude writes suggestions for review (nothing is saved); paid call.
router.post("/claude-fill", ...requirePermission("seo.manage"), claudeFillSeo);
// Saves reviewed Claude copy for one page (product form); no Claude call.
router.post(
  "/claude-apply",
  ...requirePermission("seo.manage"),
  claudeApplySeo,
);
router.put("/:id", ...requirePermission("seo.manage"), replaceSeo);
router.patch("/:id", ...requirePermission("seo.manage"), patchSeo);

export default router;
