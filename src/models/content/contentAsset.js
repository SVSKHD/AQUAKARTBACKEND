import mongoose from "mongoose";

// Images made for a job: the raw illustration and the branded banner. Files
// live in Cloudinary (the server disk is wiped on every deploy); this row only
// records where and what. One row per (job, kind).

const ContentAssetSchema = new mongoose.Schema(
  {
    job: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ContentJob",
      required: true,
    },
    kind: { type: String, enum: ["raw", "branded"], required: true },
    provider: { type: String, default: null }, // cloudflare | gemini | svg
    mimeType: { type: String, required: true },
    width: Number,
    height: Number,
    bytes: Number,
    sha256: { type: String, match: /^[0-9a-f]{64}$/ },
    publicId: String,
    url: String,
    savedAt: { type: Date, required: true },
  },
  { timestamps: true },
);

ContentAssetSchema.index({ job: 1, kind: 1 }, { unique: true });

export default mongoose.models.ContentAsset ||
  mongoose.model("ContentAsset", ContentAssetSchema, "content_assets");
