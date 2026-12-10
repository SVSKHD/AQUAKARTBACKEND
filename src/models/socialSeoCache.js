import mongoose from "mongoose";

// Social SEO research cache (src/social/seo): Meta API answers kept for a
// few days so the same hashtag/account isn't fetched again, and a ledger of
// hashtag queries (Meta allows 30 unique hashtags per account per 7 days).
// Only public post data Meta returns (caption hashtags, counts, permalink,
// time) is stored. Expired entries are removed by MongoDB (TTL index).
const SocialSeoCacheSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    kind: {
      type: String,
      enum: ["hashtag_media", "competitor", "hashtag_query", "research"],
      required: true,
      index: true,
    },
    data: { type: mongoose.Schema.Types.Mixed },
    fetchedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false },
);
SocialSeoCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
SocialSeoCacheSchema.index({ kind: 1, fetchedAt: -1 });

const SocialSeoCache =
  mongoose.models.AquaSocialSeoCache ||
  mongoose.model("AquaSocialSeoCache", SocialSeoCacheSchema);

export default SocialSeoCache;
