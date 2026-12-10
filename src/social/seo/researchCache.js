import SocialSeoCacheModel from "../../models/socialSeoCache.js";

const DAY = 24 * 60 * 60 * 1000;
export const HASHTAG_WEEKLY_LIMIT = 30;

export const createResearchCache = ({
  Cache = SocialSeoCacheModel,
  clock = () => new Date(),
} = {}) => ({
  async get(key) {
    const entry = await Cache.findOne({ key }).lean();
    return entry && entry.expiresAt > clock() ? entry : null;
  },
  async put(key, kind, data, ttlDays) {
    const now = clock();
    await Cache.updateOne(
      { key },
      {
        $set: {
          kind,
          data,
          fetchedAt: now,
          expiresAt: new Date(now.getTime() + ttlDays * DAY),
        },
      },
      { upsert: true },
    );
  },
  // Unique hashtags queried in the last 7 days (Meta's limit is 30).
  async hashtagBudget() {
    const since = new Date(clock().getTime() - 7 * DAY);
    const used = await Cache.find({
      kind: "hashtag_query",
      fetchedAt: { $gte: since },
    })
      .select("key")
      .lean();
    const tags = new Set(used.map((u) => u.key.replace(/^hq:/, "")));
    return {
      used: tags.size,
      left: Math.max(0, HASHTAG_WEEKLY_LIMIT - tags.size),
      tags,
    };
  },
  async recordHashtagQuery(tag) {
    const now = clock();
    await Cache.updateOne(
      { key: `hq:${tag}` },
      {
        $setOnInsert: { kind: "hashtag_query", data: { tag } },
        $set: { fetchedAt: now, expiresAt: new Date(now.getTime() + 8 * DAY) },
      },
      { upsert: true },
    );
  },
  // The most recent stored research whose keywords overlap these.
  async similarResearch(keywords) {
    const recent = await Cache.find({ kind: "research" })
      .sort({ fetchedAt: -1 })
      .limit(50)
      .lean();
    const keys = new Set(keywords);
    return (
      recent.find(
        (r) => (r.data?.keywords || []).filter((k) => keys.has(k)).length >= 2,
      ) || null
    );
  },
});
