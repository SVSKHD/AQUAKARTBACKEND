import mongoose from "mongoose";

// Duplicate-check index over existing blogs (published and drafts): slug,
// normalised title, title trigrams and an embedding. Filled by the write
// stage; the blogs collection itself is never changed for this.

const BlogsIndexSchema = new mongoose.Schema(
  {
    blog: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AquaBlog",
      required: true,
      unique: true,
    },
    slug: { type: String, index: true },
    title: { type: String, required: true },
    normalizedTitle: { type: String, required: true },
    trigrams: { type: [String], default: [] },
    embedding: { type: [Number], default: undefined },
    embeddingModel: { type: String, default: null },
    blogStatus: { type: String, default: null },
    blogUpdatedAt: { type: Date, default: null },
    indexedAt: { type: Date, required: true },
  },
  { timestamps: true },
);

export default mongoose.models.BlogsIndex ||
  mongoose.model("BlogsIndex", BlogsIndexSchema, "blogs_index");
