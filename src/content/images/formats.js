import sharp from "sharp";

// Final sizes for each kind of creative, and the provider size each one is
// generated at. The provider only makes 1024x1024, 1536x1024 or 1024x1536;
// the exact size is then cut locally (cover crop around the most interesting
// part), so the same input always gives the same output.
//
// safe: the margins (fractions of width/height) where text and the logo must
// not go because Instagram covers or crops them (profile row and reply bar
// on stories and reels, the 4:5 / 1:1 grid crop on posts).

export const IMAGE_FORMATS = Object.freeze({
  square: Object.freeze({
    label: "Instagram square post",
    width: 1080,
    height: 1080,
    providerSize: "1024x1024",
    safe: { top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 },
  }),
  portrait: Object.freeze({
    label: "Instagram portrait post",
    width: 1080,
    height: 1350,
    providerSize: "1024x1536",
    safe: { top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 },
  }),
  carousel: Object.freeze({
    label: "Instagram carousel slide",
    width: 1080,
    height: 1350,
    providerSize: "1024x1536",
    safe: { top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 },
  }),
  story: Object.freeze({
    label: "Instagram story",
    width: 1080,
    height: 1920,
    providerSize: "1024x1536",
    safe: { top: 0.14, bottom: 0.2, left: 0.06, right: 0.06 },
  }),
  reel_cover: Object.freeze({
    label: "Instagram reel cover",
    width: 1080,
    height: 1920,
    providerSize: "1024x1536",
    // The profile grid shows the middle 1080x1440 of a reel cover.
    safe: { top: 0.125, bottom: 0.2, left: 0.06, right: 0.06 },
  }),
  blog_banner: Object.freeze({
    label: "Blog banner (16:9)",
    width: 1920,
    height: 1080,
    providerSize: "1536x1024",
    safe: { top: 0.06, bottom: 0.06, left: 0.05, right: 0.05 },
  }),
});

export const FORMAT_NAMES = Object.keys(IMAGE_FORMATS);

export const formatOf = (name) => {
  const format = IMAGE_FORMATS[name];
  if (!format) throw new Error(`Unknown image format "${name}"`);
  return format;
};

const encode = (pipeline, type, quality) =>
  type === "jpeg"
    ? pipeline.jpeg({ quality, mozjpeg: true, chromaSubsampling: "4:4:4" })
    : type === "png"
      ? pipeline.png({ compressionLevel: 9 })
      : pipeline.webp({ quality, effort: 5 });

// Cuts `buffer` to the format's exact size and encodes it, lowering the
// quality step by step until it fits in maxBytes (never below 60). Returns
// { buffer, width, height, bytes, quality, type, fits }.
export const fitToFormat = async (
  buffer,
  name,
  { type = "webp", maxBytes = 1024 * 1024 } = {},
) => {
  const { width, height } = formatOf(name);
  const base = sharp(buffer, { limitInputPixels: 50_000_000 })
    .rotate()
    .resize(width, height, { fit: "cover", position: "attention" })
    .flatten({ background: "#ffffff" });
  let last = null;
  for (const quality of [90, 84, 78, 72, 66, 60]) {
    const out = await encode(base.clone(), type, quality).toBuffer();
    last = { buffer: out, quality };
    if (out.length <= maxBytes || type === "png") break;
  }
  return {
    buffer: last.buffer,
    width,
    height,
    bytes: last.buffer.length,
    quality: last.quality,
    type,
    fits: last.buffer.length <= maxBytes,
  };
};

// Meta accepts JPEG for feed images; the WebP is kept as the internal copy.
export const toPublishingJpeg = (buffer, name, maxBytes = 8 * 1024 * 1024) =>
  fitToFormat(buffer, name, { type: "jpeg", maxBytes });
