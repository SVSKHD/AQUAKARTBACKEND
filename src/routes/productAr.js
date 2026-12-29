import express from "express";
import multer from "multer";
import ProductArOperations from "../controllers/productAr.js";
import userAuth from "../middleware/user.js";
import { AR_LIMITS } from "../utils/arAssetValidation.js";

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.max(AR_LIMITS.glbBytes, AR_LIMITS.usdzBytes),
    files: 3,
    fields: 10,
    fieldSize: 10 * 1024,
  },
}).fields([
  { name: "glb", maxCount: 1 },
  { name: "usdz", maxCount: 1 },
  { name: "poster", maxCount: 1 },
]);

const arUpload = (req, res, next) =>
  upload(req, res, (error) => {
    if (!error) return next();
    return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({
      success: false,
      message:
        error.code === "LIMIT_FILE_SIZE"
          ? "The file is too large"
          : error.message || "Upload failed",
      code: error.code,
    });
  });

router.get("/product-ar", userAuth.checkAdmin, ProductArOperations.overview);
router.post(
  "/product-ar/generation-requests",
  userAuth.checkAdmin,
  ProductArOperations.requestGeneration,
);
router.get("/product-ar/:id", userAuth.checkAdmin, ProductArOperations.detail);
router.put("/product-ar/:id", userAuth.checkAdmin, ProductArOperations.update);
router.post(
  "/product-ar/:id/assets",
  userAuth.checkAdmin,
  arUpload,
  ProductArOperations.upload,
);
router.delete(
  "/product-ar/:id/assets/:kind",
  userAuth.checkAdmin,
  ProductArOperations.removeAsset,
);
router.post(
  "/product-ar/:id/review",
  userAuth.checkAdmin,
  ProductArOperations.review,
);
router.post(
  "/product-ar/:id/generation",
  userAuth.checkAdmin,
  ProductArOperations.reportGeneration,
);

export default router;
