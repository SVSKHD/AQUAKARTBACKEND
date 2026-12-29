import mongoose from "mongoose";
import {
  arError,
  getArOverview,
  getArProduct,
  removeArAsset,
  reportGeneration,
  requestGeneration,
  reviewArModel,
  updateArConfig,
  uploadArAssets,
} from "../services/productAr/service.js";

// Staff-only AR administration. Errors with a statusCode are safe to show;
// anything else is logged and answered with a generic message.
const handler = (run) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (req.params.id && !mongoose.Types.ObjectId.isValid(req.params.id))
      throw arError(400, "Invalid product id");
    const data = await run(req);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    if (error?.statusCode)
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.blockers ? { blockers: error.blockers } : {}),
        ...(error.validationErrors
          ? { validationErrors: error.validationErrors }
          : {}),
      });
    if (error?.name === "ValidationError")
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        fields: Object.keys(error.errors || {}),
      });
    console.error("Product AR error:", error);
    return res.status(500).json({
      success: false,
      message: "Something went wrong, please try again",
    });
  }
};

const ProductArOperations = {
  overview: handler(() => getArOverview()),
  detail: handler((req) => getArProduct(req.params.id)),
  update: handler((req) => updateArConfig(req.params.id, req.body, req.user)),
  upload: handler((req) =>
    uploadArAssets(req.params.id, {
      files: Object.fromEntries(
        Object.entries(req.files || {}).map(([kind, files]) => [
          kind,
          files[0],
        ]),
      ),
      body: req.body,
      user: req.user,
    }),
  ),
  removeAsset: handler((req) =>
    removeArAsset(req.params.id, req.params.kind, {
      body: { ...req.query, ...req.body },
      user: req.user,
    }),
  ),
  review: handler((req) => reviewArModel(req.params.id, req.body, req.user)),
  requestGeneration: handler((req) =>
    requestGeneration(req.body?.productIds, req.user),
  ),
  reportGeneration: handler((req) =>
    reportGeneration(req.params.id, req.body, req.user),
  ),
};

export default ProductArOperations;
