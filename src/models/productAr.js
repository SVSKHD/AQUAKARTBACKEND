import mongoose from "mongoose";

// AR configuration of one product, embedded in AquaProduct as `arModel`.
// The path is select:false, so no existing query returns it; the public view
// is built by src/services/productAr/view.js.
export const AR_PLACEMENTS = ["wall", "floor", "counter", "under_counter"];
export const AR_FRONT_AXES = ["length", "width"];
export const AR_SOURCE_TYPES = [
  "catalogue",
  "manufacturer",
  "measured",
  "other",
];
export const AR_GENERATION_STATES = [
  "idle",
  "requested",
  "running",
  "needs_references",
  "failed",
];
export const AR_HISTORY_LIMIT = 50;

const Actor = { type: String, maxlength: 120 };
const Issue = new mongoose.Schema(
  { code: String, message: { type: String, maxlength: 400 } },
  { _id: false },
);
const Asset = new mongoose.Schema(
  {
    id: { type: String, required: true },
    secure_url: { type: String, required: true },
    bytes: Number,
    sha256: String,
    uploadedAt: Date,
    stats: mongoose.Schema.Types.Mixed,
  },
  { _id: false },
);
const mm = { type: Number, min: 1, max: 5000 };

export const ProductArSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    placement: { type: String, enum: AR_PLACEMENTS },
    // As printed by the manufacturer. frontAxis says which of length/width
    // faces the customer.
    dimensionsMm: { type: { length: mm, width: mm, height: mm }, _id: false },
    frontAxis: { type: String, enum: AR_FRONT_AXES },
    dimensionSource: {
      type: { type: String, enum: AR_SOURCE_TYPES },
      reference: { type: String, maxlength: 500 },
    },
    verifiedAt: Date,
    verifiedBy: Actor,
    glb: Asset,
    usdz: Asset,
    poster: Asset,
    modelVersion: { type: Number, default: 0 },
    modelFamily: { type: String, maxlength: 80 },
    validationErrors: { type: [Issue], default: [] },
    review: {
      decision: { type: String, enum: ["approved", "rejected"] },
      note: { type: String, maxlength: 1000 },
      at: Date,
      by: Actor,
    },
    generation: {
      state: { type: String, enum: AR_GENERATION_STATES, default: "idle" },
      message: { type: String, maxlength: 1000 },
      missingReferences: { type: [String], default: [] },
      requestedAt: Date,
      requestedBy: Actor,
      updatedAt: Date,
    },
    history: {
      type: [
        new mongoose.Schema(
          {
            at: Date,
            by: Actor,
            action: String,
            detail: { type: String, maxlength: 1000 },
            modelVersion: Number,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    // Optimistic lock: a stale CRM tab cannot approve a model it never saw.
    revision: { type: Number, default: 0 },
    updatedAt: Date,
  },
  { _id: false },
);
