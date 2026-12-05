// Duplicate checks for topics and articles against existing blogs:
// - exact slug
// - title trigram similarity (Jaccard over character trigrams)
// - embedding cosine similarity (when embeddings are available)
// Thresholds come from settings.dedupe.

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "for",
  "how",
  "in",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "what",
  "which",
  "why",
  "with",
  "your",
  "you",
  "vs",
  "best",
]);

export const normalizeTitle = (title) =>
  String(title || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !STOP_WORDS.has(word))
    .join(" ")
    .trim();

export const trigrams = (title) => {
  const text = normalizeTitle(title);
  const grams = new Set();
  for (const word of text.split(" ").filter(Boolean)) {
    const padded = `  ${word} `;
    for (let i = 0; i < padded.length - 2; i += 1)
      grams.add(padded.slice(i, i + 3));
  }
  return [...grams];
};

export const jaccard = (a, b) => {
  const left = new Set(a);
  const right = new Set(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
};

export const cosine = (a, b) => {
  if (
    !Array.isArray(a) ||
    !Array.isArray(b) ||
    a.length !== b.length ||
    !a.length
  )
    return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

const round = (value) => Math.round(value * 1000) / 1000;

// entries: [{ title, slug, trigrams?, embedding?, embeddingModel? }]
// Returns { duplicate, reason, match, nearest[] } (nearest = closest titles,
// useful as "do not repeat" hints for the writer).
export const findSimilar = (
  candidate,
  entries,
  { titleSimilarity, embeddingSimilarity, embeddingModel },
) => {
  const grams = trigrams(candidate.title);
  const scored = entries.map((entry) => {
    const title = round(
      jaccard(
        grams,
        entry.trigrams?.length ? entry.trigrams : trigrams(entry.title),
      ),
    );
    const embedding =
      candidate.embedding &&
      entry.embedding &&
      entry.embeddingModel === embeddingModel
        ? round(cosine(candidate.embedding, entry.embedding))
        : null;
    return { entry, title, embedding };
  });

  const slugMatch = candidate.slug
    ? scored.find(({ entry }) => entry.slug && entry.slug === candidate.slug)
    : null;
  const titleMatch = scored.find((s) => s.title >= titleSimilarity);
  const embeddingMatch = scored.find(
    (s) => s.embedding !== null && s.embedding >= embeddingSimilarity,
  );
  const hit = titleMatch
    ? { reason: "title", ...titleMatch }
    : embeddingMatch
      ? { reason: "embedding", ...embeddingMatch }
      : null;

  const nearest = [...scored]
    .sort(
      (a, b) =>
        Math.max(b.title, b.embedding ?? 0) -
        Math.max(a.title, a.embedding ?? 0),
    )
    .slice(0, 8)
    .map(({ entry, title, embedding }) => ({
      title: entry.title,
      slug: entry.slug || null,
      titleScore: title,
      embeddingScore: embedding,
    }));

  return {
    duplicate: Boolean(hit),
    reason: hit?.reason || null,
    match: hit
      ? {
          title: hit.entry.title,
          slug: hit.entry.slug || null,
          titleScore: hit.title,
          embeddingScore: hit.embedding,
        }
      : null,
    slugTaken: Boolean(slugMatch),
    nearest,
  };
};
