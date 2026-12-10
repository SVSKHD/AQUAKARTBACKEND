import { extractHashtags, normalizeTag } from "./hashtags.js";

// Puts the ranked hashtags on the caption: the caption's own text is kept,
// a trailing block of hashtags is replaced, hashtags already in the text
// aren't repeated. Instagram allows at most 30 hashtags and 2,200
// characters; the CRM shows the result for editing before approval.
export const IG_MAX_HASHTAGS = 30;
export const IG_MAX_CAPTION = 2200;

export const optimizeCaption = (caption, hashtags, { max = 12 } = {}) => {
  const text = String(caption || "").trimEnd();
  // Trailing lines made only of hashtags.
  const lines = text.split("\n");
  while (lines.length && /^\s*(#[\p{L}\p{N}_]+\s*)+$/u.test(lines.at(-1)))
    lines.pop();
  const body = lines.join("\n").trimEnd();
  const inBody = new Set(extractHashtags(body));
  const limit = Math.min(max, IG_MAX_HASHTAGS - inBody.size);
  const tags = [];
  for (const entry of hashtags) {
    const tag = normalizeTag(entry.tag || entry);
    if (!tag || inBody.has(tag) || tags.includes(tag)) continue;
    tags.push(tag);
    if (tags.length >= limit) break;
  }
  let result = tags.length
    ? `${body}\n\n${tags.map((t) => `#${t}`).join(" ")}`
    : body;
  while (result.length > IG_MAX_CAPTION && tags.length) {
    tags.pop();
    result = `${body}\n\n${tags.map((t) => `#${t}`).join(" ")}`;
  }
  return { caption: result.slice(0, IG_MAX_CAPTION), hashtags: tags };
};
