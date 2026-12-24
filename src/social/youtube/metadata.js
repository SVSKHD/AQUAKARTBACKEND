import { BlogToolError } from "../../services/mcp/errors.js";

// YouTube metadata for a post (post.youtubeMeta), its defaults and checks.
// Limits from the YouTube Data API Videos resource: title ≤ 100 characters,
// description ≤ 5000, neither may contain < or >; tags ≤ 500 characters in
// total (a tag with a space counts 2 more for its quotes, plus one comma
// between tags), each ≤ 100. privacyStatus public | unlisted | private.
// status.selfDeclaredMadeForKids is the audience; status.containsSyntheticMedia
// discloses realistic altered or synthetic content.

export const YOUTUBE_PRIVACY = Object.freeze(["public", "unlisted", "private"]);
// 22 People & Blogs, 26 Howto & Style, 28 Science & Technology …
export const DEFAULT_CATEGORY_ID = "26";
export const DEFAULT_LANGUAGE = "te";
export const DEFAULT_PRIVACY = "private";
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const bad = (field, message) =>
  new BlogToolError("VALIDATION_FAILED", message, { field });

const noAngles = (text) => String(text).replace(/[<>]/g, "");

export const tagsLength = (tags) =>
  tags.reduce((sum, tag) => sum + tag.length + (tag.includes(" ") ? 2 : 0), 0) +
  Math.max(0, tags.length - 1);

// Hashtags of a caption (#RO #softener) as plain tags.
export const hashtagsOf = (caption) =>
  [...String(caption || "").matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]);

// Checks and normalises what a person or an MCP client sent. Returns only
// the fields given (a patch); throws VALIDATION_FAILED.
export const parseYoutubeMeta = (input) => {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw bad("youtube", "youtube must be an object");
  const out = {};
  if (input.title !== undefined) {
    const title = noAngles(input.title).trim();
    if (!title || title.length > 100)
      throw bad("youtube.title", "YouTube titles are 1–100 characters");
    out.title = title;
  }
  if (input.description !== undefined) {
    const description = noAngles(input.description);
    if (description.length > 5000)
      throw bad(
        "youtube.description",
        "YouTube descriptions are at most 5000 characters",
      );
    out.description = description;
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags))
      throw bad("youtube.tags", "tags must be a list");
    const tags = [
      ...new Set(
        input.tags
          .map((tag) => noAngles(tag).replace(/^#/, "").trim())
          .filter(Boolean),
      ),
    ];
    if (tags.some((tag) => tag.length > 100))
      throw bad("youtube.tags", "Each tag is at most 100 characters");
    if (tagsLength(tags) > 500)
      throw bad("youtube.tags", "Tags are at most 500 characters in total");
    out.tags = tags;
  }
  if (input.categoryId !== undefined) {
    if (!/^\d{1,3}$/.test(String(input.categoryId)))
      throw bad(
        "youtube.categoryId",
        "categoryId is a YouTube category number, e.g. 26",
      );
    out.categoryId = String(input.categoryId);
  }
  for (const key of ["language", "audioLanguage"])
    if (input[key] !== undefined) {
      if (input[key] !== null && !LANGUAGE.test(String(input[key])))
        throw bad(
          `youtube.${key}`,
          `${key} is a language code such as te or en-IN`,
        );
      out[key] = input[key];
    }
  if (input.privacy !== undefined) {
    if (!YOUTUBE_PRIVACY.includes(input.privacy))
      throw bad("youtube.privacy", "privacy is public, unlisted or private");
    out.privacy = input.privacy;
  }
  for (const key of [
    "madeForKids",
    "containsSyntheticMedia",
    "notifySubscribers",
  ])
    if (input[key] !== undefined) {
      if (typeof input[key] !== "boolean")
        throw bad(`youtube.${key}`, `${key} must be true or false`);
      out[key] = input[key];
    }
  return out;
};

// The full metadata a post would be uploaded with (stored values, else
// defaults from the post). MCP imports default to disclosing synthetic
// media (AI voice / generated visuals); a person or the client can change it.
export const youtubeMetaOf = (post) => {
  const meta = post?.youtubeMeta || {};
  const external = post?.reel?.external || null;
  const caption = String(post?.caption || "");
  const defaultTitle = noAngles(post?.title || "Aquakart")
    .slice(0, 100)
    .trim();
  const fallbackTags = [];
  for (const tag of hashtagsOf(caption)) {
    if (fallbackTags.includes(tag)) continue;
    if (tagsLength([...fallbackTags, tag]) > 500) break;
    fallbackTags.push(tag);
  }
  const language =
    meta.language !== undefined && meta.language !== null
      ? meta.language
      : external?.language || DEFAULT_LANGUAGE;
  return {
    title: meta.title || defaultTitle || "Aquakart",
    description:
      meta.description !== undefined
        ? meta.description
        : noAngles(caption).slice(0, 5000),
    tags: meta.tags || fallbackTags,
    categoryId: meta.categoryId || DEFAULT_CATEGORY_ID,
    language,
    audioLanguage: meta.audioLanguage || language,
    privacy: meta.privacy || DEFAULT_PRIVACY,
    madeForKids: meta.madeForKids ?? false,
    containsSyntheticMedia: meta.containsSyntheticMedia ?? Boolean(external),
    notifySubscribers: meta.notifySubscribers ?? true,
  };
};

// The videos.insert body for that metadata.
export const insertBody = (meta) => ({
  snippet: {
    title: meta.title,
    description: meta.description,
    tags: meta.tags,
    categoryId: meta.categoryId,
    defaultLanguage: meta.language,
    defaultAudioLanguage: meta.audioLanguage,
  },
  status: {
    privacyStatus: meta.privacy,
    selfDeclaredMadeForKids: meta.madeForKids,
    containsSyntheticMedia: meta.containsSyntheticMedia,
    embeddable: true,
  },
});

export const shortsUrl = (videoId) =>
  videoId ? `https://www.youtube.com/shorts/${videoId}` : null;
