import mongoose from "mongoose";

// Usage ledger: one row per paid image request (key = the caller's
// idempotency key, e.g. "2026-12-10:morning:image"). A row that succeeded is
// reused instead of paying again; "uncertain" rows (timeouts after sending)
// block a repeat until staff resolve them in the CRM. Never holds a
// credential.

export const GENERATION_STATUSES = Object.freeze([
  "reserved", // budget held, request being made
  "succeeded", // billed, image stored
  "failed", // OpenAI refused/failed; billed only if costUsd > 0
  "refused", // stopped here before sending (budget, daily limit)
  "uncertain", // may have been billed; needs a person to resolve
  "abandoned", // resolved by staff; a new attempt may run
]);

const ImageGenerationSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    operation: { type: String, enum: ["generate", "edit"], required: true },
    purpose: { type: String, default: null },
    jobKey: { type: String, default: null },
    prompt: { type: String, default: "" },
    quality: { type: String, default: null },
    complexity: { type: String, default: null },
    size: { type: String, default: null },
    outputFormat: { type: String, default: null },
    references: { type: Number, default: 0 },
    status: { type: String, enum: GENERATION_STATUSES, required: true },
    estimatedUsd: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    costSource: {
      type: String,
      enum: ["usage", "estimate", "none"],
      default: "none",
    },
    usage: { type: mongoose.Schema.Types.Mixed, default: null },
    error: {
      code: { type: String, default: null },
      message: { type: String, default: null },
      billed: { type: String, default: null },
    },
    asset: {
      url: { type: String, default: null },
      publicId: { type: String, default: null },
      sha256: { type: String, default: null },
      bytes: { type: Number, default: null },
      mimeType: { type: String, default: null },
    },
    day: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    reservedAt: { type: Date, default: null },
    settledAt: { type: Date, default: null },
    resolvedBy: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

ImageGenerationSchema.index({ createdAt: -1 });
ImageGenerationSchema.index({ status: 1, reservedAt: 1 });
// Content Calendar budget views.
ImageGenerationSchema.index({ day: 1 });
ImageGenerationSchema.index({ jobKey: 1 });

export default mongoose.models.ImageGeneration ||
  mongoose.model(
    "ImageGeneration",
    ImageGenerationSchema,
    "content_image_generations",
  );
