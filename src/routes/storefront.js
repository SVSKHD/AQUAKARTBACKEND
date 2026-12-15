import express from "express";
import StorefrontStats from "../controllers/storefrontStats.js";
import StorefrontCatalog from "../controllers/storefrontCatalog.js";

const router = express.Router();

router.get("/stats", StorefrontStats.getStorefrontStats);
router.get("/recent-purchases", StorefrontStats.getRecentPurchases);
router.get("/demand-areas", StorefrontStats.getDemandAreas);
router.get("/product/:slug", StorefrontCatalog.getProductPage);
router.get("/collection/:type/:title", StorefrontCatalog.getCollectionPage);

export default router;
