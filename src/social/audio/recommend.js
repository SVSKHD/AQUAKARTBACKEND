// Picks library tracks for a piece of content. Pure and generic: tracks are
// { _id, title, category, tags, notes, artist, durationSec, usageCount,
// lastUsedAt }, the content is a topic plus optional keywords. Brand or
// business words live in the caller's topic, not here.
//
// Score = mood match from the topic + word overlap with the track's title,
// tags and notes + a small bonus for safe background categories, minus
// penalties for tracks used often or recently and for `exclude` (e.g. the
// last tracks picked), so the same track isn't chosen every time.

const MOODS = {
  educational: [
    "how",
    "why",
    "what",
    "guide",
    "tips",
    "explained",
    "vs",
    "difference",
    "maintenance",
    "problem",
    "signs",
    "test",
    "tds",
    "hardness",
    "checklist",
  ],
  calm: [
    "skin",
    "hair",
    "bath",
    "bathroom",
    "spa",
    "home",
    "family",
    "health",
    "healthy",
    "soft",
    "gentle",
    "care",
    "baby",
    "relax",
  ],
  promotional: [
    "offer",
    "sale",
    "discount",
    "deal",
    "price",
    "buy",
    "free",
    "installation",
    "service",
    "book",
  ],
  energetic: [
    "festival",
    "diwali",
    "holi",
    "new",
    "launch",
    "celebrate",
    "year",
    "day",
    "independence",
    "republic",
  ],
  premium: ["premium", "luxury", "villa", "advanced", "best", "smart"],
  ambient: ["water", "rain", "nature", "clean", "pure", "fresh", "borewell"],
};
const SAFE_BACKGROUND = new Set(["instrumental", "ambient", "calm", "music"]);
const DAY = 24 * 60 * 60 * 1000;

const words = (text) =>
  String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 1);

export const moodsFor = (topic, keywords = []) => {
  const tokens = new Set([...words(topic), ...keywords.flatMap(words)]);
  const scores = Object.entries(MOODS)
    .map(([mood, list]) => [mood, list.filter((w) => tokens.has(w)).length])
    .filter(([, hits]) => hits > 0)
    .sort((a, b) => b[1] - a[1]);
  return scores.map(([mood]) => mood);
};

export const recommendAudio = (
  tracks,
  { topic = "", keywords = [], exclude = [], limit = 5, now = new Date() } = {},
) => {
  const tokens = new Set([...words(topic), ...keywords.flatMap(words)]);
  const moods = moodsFor(topic, keywords);
  const excluded = new Set(exclude.map(String));
  const scored = tracks.map((audio) => {
    const reasons = [];
    let score = 0;
    const moodRank = moods.indexOf(audio.category);
    if (moodRank >= 0) {
      score += 4 - Math.min(2, moodRank);
      reasons.push(`${audio.category} suits the topic`);
    } else if (SAFE_BACKGROUND.has(audio.category)) {
      score += 1;
    }
    const trackWords = new Set([
      ...words(audio.title),
      ...(audio.tags || []).flatMap(words),
      ...words(audio.notes),
    ]);
    const overlap = [...tokens].filter((w) => trackWords.has(w));
    if (overlap.length) {
      score += Math.min(4, overlap.length * 2);
      reasons.push(`matches "${overlap.slice(0, 3).join(", ")}"`);
    }
    if ((audio.durationSec || 0) >= 10) score += 0.5;
    const uses = Number(audio.usageCount) || 0;
    if (uses) score -= Math.min(3, uses * 0.4);
    if (audio.lastUsedAt) {
      const age = now.getTime() - new Date(audio.lastUsedAt).getTime();
      if (age < 2 * DAY) {
        score -= 3;
        reasons.push("used in the last 2 days");
      } else if (age < 7 * DAY) {
        score -= 1.5;
        reasons.push("used this week");
      }
    }
    if (excluded.has(String(audio._id))) {
      score -= 6;
      reasons.push("picked recently");
    }
    return { audio, score: Math.round(score * 100) / 100, reasons };
  });
  return scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        (Number(a.audio.usageCount) || 0) - (Number(b.audio.usageCount) || 0) ||
        new Date(a.audio.lastUsedAt || 0) - new Date(b.audio.lastUsedAt || 0) ||
        String(a.audio._id).localeCompare(String(b.audio._id)),
    )
    .slice(0, Math.max(1, limit));
};

// The part of a track used for a Reel of `durationSec`: skips a quiet intro
// on longer tracks, loops tracks shorter than the video.
export const defaultSegment = (audio, durationSec = 10) => {
  const length = Number(audio?.durationSec) || 0;
  if (length <= durationSec + 0.5)
    return { startSec: 0, endSec: Math.round(length * 100) / 100, loop: true };
  const start =
    length >= 30 ? Math.min(Math.round(length * 0.1), length - durationSec) : 0;
  return {
    startSec: start,
    endSec: Math.round((start + durationSec) * 100) / 100,
    loop: false,
  };
};
