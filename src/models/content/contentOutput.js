import mongoose from "mongoose";
import { STAGES } from "../../content/statuses.js";

// What each stage produced for a job (plan, article JSON, validation report,
// draft reference). One row per (job, stage): a re-run overwrites, never adds.

const ContentOutputSchema = new mongoose.Schema(
  {
    job: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ContentJob",
      required: true,
    },
    stage: { type: String, enum: STAGES, required: true },
    data: { type: mongoose.Schema.Types.Mixed, required: true },
    savedAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

ContentOutputSchema.index({ job: 1, stage: 1 }, { unique: true });

export default mongoose.models.ContentOutput ||
  mongoose.model("ContentOutput", ContentOutputSchema, "content_outputs");
