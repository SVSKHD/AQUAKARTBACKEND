import { writeAudit } from "../../services/audit.js";
import {
  productImageStatus,
  runProductClaudeFill,
  runProductImage,
} from "../../services/productAi.js";
import { aiFailureResponse } from "../../utils/aiHttpErrors.js";

// CRM Add/Edit Product: "Fill with Claude" and "Create with GPT Image".
// Neither changes a product; staff save the product as usual.

const fail = (res, error, fallback) => {
  const failure = aiFailureResponse(error);
  if (failure) return res.status(failure.status).json(failure.body);
  console.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};

// POST /crm/ai/product-fill
export const productClaudeFill = async (req, res) => {
  try {
    const data = await runProductClaudeFill(req.body);
    await writeAudit({
      req,
      action: "product.claude_fill",
      resourceType: "product",
      metadata: {
        title: String(req.body?.title || "").slice(0, 200),
        model: data.model,
        usage: data.usage,
      },
    });
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error, "Unable to get product copy from Claude");
  }
};

// GET /crm/ai/product-image: ready, problems, budget, cost per picture.
export const productImageInfo = async (_req, res) => {
  try {
    return res.json({ success: true, data: await productImageStatus() });
  } catch (error) {
    return fail(res, error, "Unable to read the image generation status");
  }
};

// POST /crm/ai/product-image { requestId, mode, title, brand, ..., photo? }
export const productImageCreate = async (req, res) => {
  try {
    const data = await runProductImage(req.body);
    await writeAudit({
      req,
      action: "product.gpt_image",
      resourceType: "product",
      metadata: {
        mode: data.mode,
        title: String(req.body?.title || "").slice(0, 200),
        publicId: data.publicId,
        costUsd: data.costUsd,
        reused: data.reused,
      },
    });
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error, "Unable to create the product picture");
  }
};
