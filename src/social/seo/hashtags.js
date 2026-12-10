// Hashtag helpers for the Social SEO module. Pure functions, no network.
// Brand- or business-specific words come from the caller (settings,
// topic), never from here, so the module is reusable for any account.

const STOP = new Set(
  "a an and are as at be best by can do does for from get has have how in into is it its of on or our should the this to vs what when which why will with you your".split(
    " ",
  ),
);

export const normalizeTag = (value) =>
  String(value || "")
    .replace(/^#/, "")
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}_]/gu, "")
    .toLowerCase()
    .slice(0, 60);

// #tags in a caption, normalized, unique.
export const extractHashtags = (text) => [
  ...new Set(
    (String(text || "").match(/#[\p{L}\p{N}_]+/gu) || [])
      .map(normalizeTag)
      .filter((tag) => tag.length >= 3),
  ),
];

export const keywordsOf = (topic, extra = []) => {
  const words = String(topic || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
  return [...new Set([...extra.map((k) => k.toLowerCase()), ...words])].slice(
    0,
    12,
  );
};

// Hashtags built only from the topic's own words (plus an optional
// location). Used to seed the live search, and labelled as suggestions when
// no live research is available.
export const topicHashtags = (topic, { location = "", extra = [] } = {}) => {
  const words = keywordsOf(topic);
  const tags = new Set();
  for (let i = 0; i < words.length; i += 1) {
    tags.add(normalizeTag(words[i]));
    if (words[i + 1]) tags.add(normalizeTag(`${words[i]}${words[i + 1]}`));
  }
  for (const tag of extra) tags.add(normalizeTag(tag));
  const place = normalizeTag(location);
  if (place) {
    tags.add(place);
    if (words[0]) tags.add(normalizeTag(`${words[0]}${place}`));
  }
  return [...tags].filter((t) => t.length >= 4 && t.length <= 40);
};

// Ranks hashtags seen in related posts.
// observations: [{ tag, likeCount, commentsCount, timestamp, source }]
export const rankHashtags = (
  observations,
  { keywords = [], location = "", now = new Date(), limit = 12 } = {},
) => {
  const keys = keywords.map(normalizeTag).filter(Boolean);
  const place = normalizeTag(location);
  const byTag = new Map();
  for (const o of observations) {
    const tag = normalizeTag(o.tag);
    if (!tag) continue;
    const entry = byTag.get(tag) || {
      tag,
      posts: 0,
      engagement: 0,
      newest: 0,
      sources: new Set(),
    };
    entry.posts += 1;
    entry.engagement += (o.likeCount || 0) + 2 * (o.commentsCount || 0);
    entry.newest = Math.max(entry.newest, new Date(o.timestamp || 0).getTime());
    if (o.source) entry.sources.add(o.source);
    byTag.set(tag, entry);
  }
  const day = 24 * 60 * 60 * 1000;
  return [...byTag.values()]
    .map((e) => {
      const relevance = keys.some((k) => e.tag.includes(k) || k.includes(e.tag))
        ? 3
        : 0;
      const ageDays = e.newest ? (now.getTime() - e.newest) / day : 365;
      const recency = ageDays < 14 ? 2 : ageDays < 60 ? 1 : 0;
      const engagement = Math.min(3, Math.log10(1 + e.engagement / e.posts));
      const local = place && e.tag.includes(place) ? 1.5 : 0;
      const spread = Math.min(2, e.posts / 3);
      return {
        tag: e.tag,
        score:
          Math.round(
            (relevance + recency + engagement + local + spread) * 100,
          ) / 100,
        posts: e.posts,
        sources: [...e.sources],
      };
    })
    .filter((e) => e.score >= 1.5 || e.posts >= 2)
    .sort((a, b) => b.score - a.score || b.posts - a.posts)
    .slice(0, limit);
};
