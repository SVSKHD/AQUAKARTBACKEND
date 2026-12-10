import mongoose from "mongoose";

// Topic pool the plan stage picks from. A topic used for a draft is not
// picked again until the cooldown in settings (dedupe.topicCooldownDays).

const ContentTopicSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    keyword: { type: String, trim: true, maxlength: 120 },
    cluster: { type: String, trim: true, maxlength: 80 },
    // Topic mix focus (settings.topicMix.groups[].id); older topics have
    // none and are matched by keywords.
    focus: { type: String, trim: true, maxlength: 40, default: null },
    status: {
      type: String,
      enum: ["available", "reserved", "used", "blocked"],
      default: "available",
      index: true,
    },
    source: { type: String, enum: ["seed", "ai", "crm"], default: "ai" },
    reservedBy: { type: mongoose.Schema.Types.ObjectId, ref: "ContentJob" },
    blockedReason: { type: String, maxlength: 300, default: null },
    usedAt: { type: Date, default: null },
    useCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);

ContentTopicSchema.index({ status: 1, usedAt: 1 });

export default mongoose.models.ContentTopic ||
  mongoose.model("ContentTopic", ContentTopicSchema, "content_topics");
