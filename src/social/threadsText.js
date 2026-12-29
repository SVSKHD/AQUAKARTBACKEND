// What a post sends to Threads: the same caption and media as Instagram,
// within Threads' limits (Threads API, media containers):
//   text   at most 500 characters
//   IMAGE  JPEG or PNG, at most 8 MB, 320-1440 px wide (Threads resizes)
//   VIDEO  MOV or MP4 (H.264/HEVC, AAC), at most 5 minutes and 1 GB
// Pure functions, no I/O.

export const THREADS_TEXT_LIMIT = 500;
export const THREADS_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const chars = (text) => Array.from(text);
const lengthOf = (text) => chars(text).length;

// A trailing block of hashtags (Instagram style) is split off so it can be
// dropped first when the caption is too long.
const splitHashtags = (caption) => {
  const match = /(?:^|\s)((?:#[\p{L}\p{N}_]+[ \t]*\n?\s*)+)$/u.exec(caption);
  if (!match) return { body: caption.trim(), tags: [] };
  const body = caption.slice(0, caption.length - match[1].length).trim();
  const tags = match[1].split(/\s+/).filter((t) => t.startsWith("#"));
  return { body, tags };
};

// The caption carries Instagram's reel link (aquakart.co.in/r/i/270102a); on
// Threads it becomes the Threads link of the same reel, so visits are counted
// for the right platform. The website sends both to the shop.
const threadsLinks = (text) =>
  text.replace(/(\baquakart\.co\.in\/r\/)i(?=\/\d{6}[abc]\b)/g, "$1t");

// { text, shortened }: the caption (with its reel link) when it fits; otherwise the
// caption without its trailing hashtags plus as many of them as fit; and
// when the text itself is too long, cut at a word boundary with "…".
export const threadsText = (caption, limit = THREADS_TEXT_LIMIT) => {
  const text = threadsLinks(
    String(caption ?? "").replace(/\r\n?/g, "\n"),
  ).trim();
  if (lengthOf(text) <= limit) return { text, shortened: false };
  const { body, tags } = splitHashtags(text);
  if (lengthOf(body) <= limit) {
    let out = body;
    let separator = "\n\n";
    for (const tag of tags) {
      const next = `${out}${separator}${tag}`;
      if (lengthOf(next) > limit) break;
      out = next;
      separator = " ";
    }
    return { text: out, shortened: true };
  }
  const cut = chars(body)
    .slice(0, limit - 1)
    .join("");
  const boundary = cut.search(/\s+\S*$/);
  const trimmed = (boundary > limit * 0.6 ? cut.slice(0, boundary) : cut)
    .replace(/[\s,.;:!-]+$/u, "")
    .trimEnd();
  return { text: `${trimmed}…`, shortened: true };
};

// A Cloudinary image URL Threads accepts: JPEG/PNG under 8 MB. Other formats
// (WebP, AVIF, ...) or larger files get a JPEG delivery transformation of
// the same asset; nothing is uploaded again.
export const threadsImageUrl = (media) => {
  const url = String(media?.imageUrl || "");
  if (!url) return null;
  const format = String(media?.format || "").toLowerCase();
  const okFormat = ["jpg", "jpeg", "png"].includes(format);
  const okSize = !media?.bytes || media.bytes <= THREADS_IMAGE_MAX_BYTES;
  if (okFormat && okSize) return url;
  const marker = "/image/upload/";
  if (url.startsWith("https://res.cloudinary.com/") && url.includes(marker))
    return url.replace(marker, `${marker}f_jpg,q_auto:good,w_1440,c_limit/`);
  return url;
};

// { mediaType, imageUrl | videoUrl } for the post, or null when its media
// is gone (e.g. cleaned up).
export const threadsMediaFor = (post) => {
  if (post?.format === "reel") {
    const url = post.reel?.render?.video?.url;
    return url ? { mediaType: "VIDEO", videoUrl: url } : null;
  }
  const imageUrl = threadsImageUrl(post?.media);
  return imageUrl ? { mediaType: "IMAGE", imageUrl } : null;
};
