import mongoose from "mongoose";

// Running totals for paid image generation, one document per provider
// (_id "openai"). spentUsd = settled costs (real usage, or the estimate when
// the outcome is unknown); reservedUsd = estimates held by requests in
// flight. Reservations are taken with one conditional update, so concurrent
// requests can never pass the cap together. These are the application's own
// numbers, not the OpenAI account balance.

const ImageBudgetSchema = new mongoose.Schema(
  {
    _id: { type: String },
    spentUsd: { type: Number, default: 0 },
    reservedUsd: { type: Number, default: 0 },
    day: { type: String, default: "" },
    dayCount: { type: Number, default: 0 },
    reconciliations: {
      type: [
        {
          _id: false,
          at: Date,
          by: String,
          previousSpentUsd: Number,
          spentUsd: Number,
          note: String,
        },
      ],
      default: [],
    },
  },
  { timestamps: true, minimize: false },
);

export default mongoose.models.ImageBudget ||
  mongoose.model("ImageBudget", ImageBudgetSchema, "content_image_budget");
