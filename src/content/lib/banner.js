import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

// Fixed 1920x1080 WebP blog banner, composed with sharp:
//   - the real Aquakart logo file in a reserved top-left zone (with clear
//     space); nothing else may enter that zone
//   - eyebrow, headline (Playfair Display Bold) and subline (Inter) on the
//     left, rendered from the bundled font files
//   - the illustration on the right
// Image models never draw text or the logo; all lettering happens here.

export const BANNER = Object.freeze({ width: 1920, height: 1080, margin: 96 });

const COLORS = Object.freeze({
  backgroundTop: "#F4F9FC",
  backgroundBottom: "#E2F1F8",
  accent: "#0EA5C6",
  eyebrow: "#0E7490",
  headline: "#0B3B5C",
  subline: "#334155",
  card: "#FFFFFF",
});

const FONT_DIR = fileURLToPath(
  new URL("../../../assets/fonts/", import.meta.url),
);
export const FONTS = Object.freeze({
  headline: {
    family: "Playfair Display Bold",
    file: `${FONT_DIR}PlayfairDisplay-Bold.ttf`,
  },
  eyebrow: { family: "Inter SemiBold", file: `${FONT_DIR}Inter-SemiBold.ttf` },
  subline: { family: "Inter", file: `${FONT_DIR}Inter-Regular.ttf` },
});

export class BannerError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = "BannerError";
    this.code = code;
    this.retryable = retryable;
  }
}

const rect = (x, y, width, height) => ({ x, y, width, height });
export const intersects = (a, b) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;
const inside = (inner, outer) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

// Pure layout: zones for logo (with clear space), text and illustration.
export const computeLayout = ({ logoWidth, logoHeight, clearSpaceRatio }) => {
  const { width: W, height: H, margin: M } = BANNER;
  const clear = Math.ceil(logoHeight * clearSpaceRatio);
  const offset = Math.max(M, clear);
  const logo = rect(offset, offset, logoWidth, logoHeight);
  const logoZone = rect(
    logo.x - clear,
    logo.y - clear,
    logoWidth + 2 * clear,
    logoHeight + 2 * clear,
  );
  const textTop = logoZone.y + logoZone.height + 24;
  const text = rect(M, textTop, 860, H - M - textTop);
  const art = rect(1010, M, W - M - 1010, H - 2 * M);
  const canvas = rect(0, 0, W, H);

  const problems = [];
  if (!inside(logoZone, canvas)) problems.push("logo zone leaves the canvas");
  if (intersects(logoZone, text)) problems.push("text enters the logo zone");
  if (intersects(logoZone, art))
    problems.push("illustration enters the logo zone");
  if (intersects(text, art)) problems.push("text overlaps the illustration");
  if (text.height < 360) problems.push("not enough room for the headline");
  if (problems.length)
    throw new BannerError(
      "LAYOUT_INVALID",
      `Banner layout invalid: ${problems.join("; ")}`,
    );
  return { canvas, logo, logoZone, text, art, clear };
};

const escapeMarkup = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

// spacing: extra line spacing as a share of the size (0.1 for the banners;
// the editorial social layout uses tighter lines).
const renderText = async ({
  text,
  font,
  size,
  color,
  width,
  spacing = 0.1,
}) => {
  const { data, info } = await sharp({
    text: {
      text: `<span foreground="${color}">${escapeMarkup(text)}</span>`,
      font: `${font.family} ${size}`,
      fontfile: font.file,
      width,
      wrap: "word",
      rgba: true,
      spacing: Math.round(size * spacing),
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

// Largest size (down to `min`) at which the text fits in width x maxHeight.
const fitText = async ({
  text,
  font,
  color,
  width,
  maxHeight,
  start,
  min,
  step,
  spacing,
}) => {
  for (let size = start; size >= min; size -= step) {
    const rendered = await renderText({
      text,
      font,
      size,
      color,
      width,
      spacing,
    });
    if (rendered.height <= maxHeight && rendered.width <= width)
      return { ...rendered, size };
  }
  throw new BannerError(
    "TEXT_OVERFLOW",
    `"${text.slice(0, 40)}…" does not fit the banner`,
  );
};

const backgroundSvg = ({ art }) => {
  const { width: W, height: H } = BANNER;
  const cx = art.x + art.width / 2;
  const cy = art.y + art.height / 2;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${COLORS.backgroundTop}"/>
      <stop offset="1" stop-color="${COLORS.backgroundBottom}"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <circle cx="${cx + 120}" cy="${cy - 60}" r="${art.height * 0.55}" fill="${COLORS.accent}" fill-opacity="0.08"/>
  <circle cx="${cx - 180}" cy="${cy + 260}" r="${art.height * 0.28}" fill="${COLORS.accent}" fill-opacity="0.06"/>
</svg>`);
};

const roundedMask = (width, height, radius) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" rx="${radius}" ry="${radius}" fill="#fff"/></svg>`,
  );

// Illustration fitted into the art zone (cover), rounded corners.
const prepareArt = async (illustration, art) => {
  const size = Math.min(art.width, art.height);
  const fitted = await sharp(illustration)
    .resize(size, size, { fit: "cover", position: "attention" })
    .ensureAlpha()
    .composite([{ input: roundedMask(size, size, 40), blend: "dest-in" }])
    .png()
    .toBuffer();
  return {
    data: fitted,
    left: Math.round(art.x + (art.width - size) / 2),
    top: Math.round(art.y + (art.height - size) / 2),
    size,
  };
};

const prepareLogo = async (logoBuffer, widthPercent) => {
  const logoWidth = Math.round((BANNER.width * widthPercent) / 100);
  const { data, info } = await sharp(logoBuffer)
    .resize({ width: logoWidth, fit: "inside", withoutEnlargement: false })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

const MAX_BYTES = 700 * 1024;

export const renderBanner = async ({
  illustration,
  logo: logoBuffer,
  eyebrow,
  headline,
  subline,
  widthPercent,
  clearSpaceRatio,
}) => {
  const logo = await prepareLogo(logoBuffer, widthPercent);
  const layout = computeLayout({
    logoWidth: logo.width,
    logoHeight: logo.height,
    clearSpaceRatio,
  });
  const { text } = layout;

  const eyebrowImg = eyebrow
    ? await fitText({
        text: eyebrow.toUpperCase(),
        font: FONTS.eyebrow,
        color: COLORS.eyebrow,
        width: text.width,
        maxHeight: 48,
        start: 30,
        min: 22,
        step: 2,
      })
    : null;
  const subImg = subline
    ? await fitText({
        text: subline,
        font: FONTS.subline,
        color: COLORS.subline,
        width: text.width - 40,
        maxHeight: 120,
        start: 38,
        min: 28,
        step: 2,
      })
    : null;
  const reserved =
    (eyebrowImg ? eyebrowImg.height + 28 : 0) +
    (subImg ? subImg.height + 36 : 0) +
    30;
  const headImg = await fitText({
    text: headline,
    font: FONTS.headline,
    color: COLORS.headline,
    width: text.width,
    maxHeight: Math.min(380, text.height - reserved),
    start: 92,
    min: 56,
    step: 4,
  });

  // Vertically centre the text block inside the text zone.
  const blockHeight = reserved - 30 + headImg.height + 30;
  let y = text.y + Math.max(0, Math.round((text.height - blockHeight) / 2));
  const layers = [];
  const placed = [];
  const place = (image, x) => {
    const box = rect(x, y, image.width, image.height);
    if (intersects(box, layout.logoZone) || !inside(box, text))
      throw new BannerError("LAYOUT_INVALID", "Text would enter the logo zone");
    layers.push({ input: image.data, left: x, top: y });
    placed.push(box);
    y += image.height;
  };
  if (eyebrowImg) {
    place(eyebrowImg, text.x);
    y += 28;
  }
  place(headImg, text.x);
  y += 18;
  const accentBar = { x: text.x, y, width: 120, height: 8 };
  layers.push({
    input: Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="8"><rect width="120" height="8" rx="4" fill="${COLORS.accent}"/></svg>`,
    ),
    left: accentBar.x,
    top: accentBar.y,
  });
  y += 8 + 28;
  if (subImg) place(subImg, text.x);

  const art = await prepareArt(illustration, layout.art);
  const artBox = rect(art.left, art.top, art.size, art.size);
  if (intersects(artBox, layout.logoZone))
    throw new BannerError(
      "LAYOUT_INVALID",
      "Illustration would enter the logo zone",
    );

  const base = sharp(backgroundSvg(layout)).composite([
    { input: art.data, left: art.left, top: art.top },
    ...layers,
    { input: logo.data, left: layout.logo.x, top: layout.logo.y },
  ]);
  const flat = await base.png().toBuffer();
  let quality = 90;
  let output = await sharp(flat)
    .webp({ quality, effort: 5 })
    .toBuffer({ resolveWithObject: true });
  while (output.data.length > MAX_BYTES && quality > 60) {
    quality -= 10;
    output = await sharp(flat)
      .webp({ quality, effort: 5 })
      .toBuffer({ resolveWithObject: true });
  }
  if (
    output.info.width !== BANNER.width ||
    output.info.height !== BANNER.height
  )
    throw new BannerError("LAYOUT_INVALID", "Banner has the wrong size");

  return {
    buffer: output.data,
    width: output.info.width,
    height: output.info.height,
    bytes: output.data.length,
    quality,
    layout: {
      logo: layout.logo,
      logoZone: layout.logoZone,
      text: placed,
      art: artBox,
      headlineSize: headImg.size,
    },
  };
};

// ---------------------------------------------------------------------------
// Square 1000x1000 version of the same banner for Instagram: same colours,
// fonts, illustration and real logo file (never redrawn), stacked
// vertically: logo top-left in its reserved zone, text below it, the
// illustration under the text. The 1920x1080 blog banner above is untouched.

export const SQUARE = Object.freeze({ width: 1000, height: 1000, margin: 64 });

export const computeSquareLayout = ({
  logoWidth,
  logoHeight,
  clearSpaceRatio,
}) => {
  const { width: W, height: H, margin: M } = SQUARE;
  const clear = Math.ceil(logoHeight * clearSpaceRatio);
  const offset = Math.max(M, clear);
  const logo = rect(offset, offset, logoWidth, logoHeight);
  const logoZone = rect(
    logo.x - clear,
    logo.y - clear,
    logoWidth + 2 * clear,
    logoHeight + 2 * clear,
  );
  const textTop = logoZone.y + logoZone.height + 16;
  const text = rect(M, textTop, W - 2 * M, 330);
  const artTop = text.y + text.height + 24;
  const art = rect(M, artTop, W - 2 * M, H - M - artTop);
  const canvas = rect(0, 0, W, H);

  const problems = [];
  if (!inside(logoZone, canvas)) problems.push("logo zone leaves the canvas");
  if (intersects(logoZone, text)) problems.push("text enters the logo zone");
  if (intersects(logoZone, art))
    problems.push("illustration enters the logo zone");
  if (intersects(text, art)) problems.push("text overlaps the illustration");
  if (art.height < 320) problems.push("not enough room for the illustration");
  if (problems.length)
    throw new BannerError(
      "LAYOUT_INVALID",
      `Square layout invalid: ${problems.join("; ")}`,
    );
  return { canvas, logo, logoZone, text, art, clear };
};

const squareBackgroundSvg = ({ art }) => {
  const { width: W, height: H } = SQUARE;
  const cx = art.x + art.width / 2;
  const cy = art.y + art.height / 2;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${COLORS.backgroundTop}"/>
      <stop offset="1" stop-color="${COLORS.backgroundBottom}"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <circle cx="${cx + 220}" cy="${cy - 40}" r="${art.height * 0.6}" fill="${COLORS.accent}" fill-opacity="0.08"/>
  <circle cx="${cx - 260}" cy="${cy + 120}" r="${art.height * 0.3}" fill="${COLORS.accent}" fill-opacity="0.06"/>
</svg>`);
};

export const renderSquareBanner = async ({
  illustration,
  logo: logoBuffer,
  eyebrow,
  headline,
  subline,
  widthPercent,
  clearSpaceRatio,
}) => {
  const logoWidth = Math.round((SQUARE.width * widthPercent) / 100);
  const { data: logoData, info: logoInfo } = await sharp(logoBuffer)
    .resize({ width: logoWidth, fit: "inside", withoutEnlargement: false })
    .png()
    .toBuffer({ resolveWithObject: true });
  const layout = computeSquareLayout({
    logoWidth: logoInfo.width,
    logoHeight: logoInfo.height,
    clearSpaceRatio,
  });
  const { text } = layout;

  const eyebrowImg = eyebrow
    ? await fitText({
        text: eyebrow.toUpperCase(),
        font: FONTS.eyebrow,
        color: COLORS.eyebrow,
        width: text.width,
        maxHeight: 40,
        start: 26,
        min: 18,
        step: 2,
      })
    : null;
  const subImg = subline
    ? await fitText({
        text: subline,
        font: FONTS.subline,
        color: COLORS.subline,
        width: text.width,
        maxHeight: 90,
        start: 30,
        min: 22,
        step: 2,
      })
    : null;
  const reserved =
    (eyebrowImg ? eyebrowImg.height + 18 : 0) +
    (subImg ? subImg.height + 26 : 0) +
    7 +
    26 +
    18;
  const headImg = await fitText({
    text: headline,
    font: FONTS.headline,
    color: COLORS.headline,
    width: text.width,
    maxHeight: Math.max(90, text.height - reserved),
    start: 66,
    min: 40,
    step: 4,
  });

  let y = text.y;
  const layers = [];
  const placed = [];
  const place = (image) => {
    const box = rect(text.x, y, image.width, image.height);
    if (intersects(box, layout.logoZone) || !inside(box, text))
      throw new BannerError(
        "TEXT_OVERFLOW",
        "Text does not fit the square banner",
      );
    layers.push({ input: image.data, left: text.x, top: y });
    placed.push(box);
    y += image.height;
  };
  if (eyebrowImg) {
    place(eyebrowImg);
    y += 18;
  }
  place(headImg);
  y += 26;
  layers.push({
    input: Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="7"><rect width="100" height="7" rx="3.5" fill="${COLORS.accent}"/></svg>`,
    ),
    left: text.x,
    top: y,
  });
  y += 7 + 18;
  if (subImg) place(subImg);

  const art = await prepareArt(illustration, layout.art);
  const artBox = rect(art.left, art.top, art.size, art.size);
  if (intersects(artBox, layout.logoZone) || intersects(artBox, text))
    throw new BannerError(
      "LAYOUT_INVALID",
      "Illustration would enter the text or logo zone",
    );

  const flat = await sharp(squareBackgroundSvg(layout))
    .composite([
      { input: art.data, left: art.left, top: art.top },
      ...layers,
      { input: logoData, left: layout.logo.x, top: layout.logo.y },
    ])
    .png()
    .toBuffer();
  // JPEG: what Instagram's API takes for feed images.
  let quality = 90;
  let output = await sharp(flat)
    .flatten({ background: COLORS.backgroundBottom })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  while (output.data.length > MAX_BYTES && quality > 60) {
    quality -= 10;
    output = await sharp(flat)
      .flatten({ background: COLORS.backgroundBottom })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
  }
  if (
    output.info.width !== SQUARE.width ||
    output.info.height !== SQUARE.height
  )
    throw new BannerError("LAYOUT_INVALID", "Square banner has the wrong size");

  return {
    buffer: output.data,
    width: output.info.width,
    height: output.info.height,
    bytes: output.data.length,
    quality,
    format: "jpeg",
    layout: {
      logo: layout.logo,
      logoZone: layout.logoZone,
      text: placed,
      art: artBox,
      headlineSize: headImg.size,
    },
  };
};

// ---------------------------------------------------------------------------
// Photo square (1000x1000) for Gemini photos: the photo fills the frame, a
// dark scrim at the top carries the WHITE logo file (never redrawn) in its
// reserved zone, and a navy scrim at the bottom carries white text.

const PHOTO_COLORS = Object.freeze({
  eyebrow: "#7FE3F5",
  headline: "#FFFFFF",
  subline: "#E2EEF5",
  accent: "#22C3E6",
  scrim: "#04192B",
});
const PHOTO_TEXT_HEIGHT = 350;

// Frames for the photo layout. The square is the original Instagram post;
// the Reel frame (1080x1920, 9:16) keeps the logo and text inside
// Instagram's safe areas (profile row at the top, caption and buttons at
// the bottom, action icons on the right), the same fractions as the
// reel_cover format in src/content/images/formats.js.
export const PHOTO_FRAMES = Object.freeze({
  square: Object.freeze({
    ...SQUARE,
    safe: { top: 0, bottom: 0, left: 0, right: 0 },
    textHeight: PHOTO_TEXT_HEIGHT,
    headline: { start: 70, min: 40 },
  }),
  reel: Object.freeze({
    width: 1080,
    height: 1920,
    margin: 64,
    safe: { top: 0.125, bottom: 0.2, left: 0.06, right: 0.06 },
    textHeight: 520,
    headline: { start: 84, min: 48 },
    maxBytes: 1200 * 1024,
  }),
  // Instagram feed portrait (4:5), the post's picture in Reel mode, so every
  // post can be approved and published as a picture. No app overlays in the
  // feed, so no extra safe zones.
  feed: Object.freeze({
    width: 1080,
    height: 1350,
    margin: 64,
    safe: { top: 0, bottom: 0, left: 0, right: 0 },
    textHeight: 440,
    headline: { start: 78, min: 44 },
    maxBytes: 1000 * 1024,
  }),
});

export const computePhotoSquareLayout = ({
  logoWidth,
  logoHeight,
  clearSpaceRatio,
  frame = PHOTO_FRAMES.square,
}) => {
  const { width: W, height: H, margin } = frame;
  const top = Math.max(margin, Math.round(H * frame.safe.top));
  const left = Math.max(margin, Math.round(W * frame.safe.left));
  const right = Math.max(margin, Math.round(W * frame.safe.right));
  const bottom = Math.max(margin, Math.round(H * frame.safe.bottom));
  const M = margin;
  const clear = Math.ceil(logoHeight * clearSpaceRatio);
  const logo = rect(
    Math.max(left, clear),
    Math.max(top, clear),
    logoWidth,
    logoHeight,
  );
  const logoZone = rect(
    logo.x - clear,
    logo.y - clear,
    logoWidth + 2 * clear,
    logoHeight + 2 * clear,
  );
  const text = rect(
    left,
    H - bottom - frame.textHeight,
    W - left - right,
    frame.textHeight,
  );
  void M;
  const canvas = rect(0, 0, W, H);
  const problems = [];
  if (!inside(logoZone, canvas)) problems.push("logo zone leaves the canvas");
  if (intersects(logoZone, text)) problems.push("text enters the logo zone");
  if (problems.length)
    throw new BannerError(
      "LAYOUT_INVALID",
      `Photo square layout invalid: ${problems.join("; ")}`,
    );
  // Top scrim covers the logo zone; the bottom one is sized to the text.
  const topScrim = logoZone.y + logoZone.height + 120;
  return { canvas, logo, logoZone, text, clear, topScrim };
};

const photoScrimSvg = ({ topScrim, bottomScrim, frame = SQUARE }) => {
  const { width: W, height: H } = frame;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="top" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${PHOTO_COLORS.scrim}" stop-opacity="0.62"/>
      <stop offset="1" stop-color="${PHOTO_COLORS.scrim}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="bottom" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${PHOTO_COLORS.scrim}" stop-opacity="0"/>
      <stop offset="0.45" stop-color="${PHOTO_COLORS.scrim}" stop-opacity="0.72"/>
      <stop offset="1" stop-color="${PHOTO_COLORS.scrim}" stop-opacity="0.92"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${topScrim}" fill="url(#top)"/>
  <rect y="${bottomScrim}" width="${W}" height="${H - bottomScrim}" fill="url(#bottom)"/>
</svg>`);
};

export const renderPhotoSquare = async ({
  photo,
  logo: logoBuffer,
  eyebrow,
  headline,
  subline,
  widthPercent,
  clearSpaceRatio,
  frame = PHOTO_FRAMES.square,
}) => {
  const logoWidth = Math.round((frame.width * widthPercent) / 100);
  const { data: logoData, info: logoInfo } = await sharp(logoBuffer)
    .resize({ width: logoWidth, fit: "inside", withoutEnlargement: false })
    .png()
    .toBuffer({ resolveWithObject: true });
  const layout = computePhotoSquareLayout({
    logoWidth: logoInfo.width,
    logoHeight: logoInfo.height,
    clearSpaceRatio,
    frame,
  });
  const { text } = layout;

  const eyebrowImg = eyebrow
    ? await fitText({
        text: eyebrow.toUpperCase(),
        font: FONTS.eyebrow,
        color: PHOTO_COLORS.eyebrow,
        width: text.width,
        maxHeight: 40,
        start: 26,
        min: 18,
        step: 2,
      })
    : null;
  const subImg = subline
    ? await fitText({
        text: subline,
        font: FONTS.subline,
        color: PHOTO_COLORS.subline,
        width: text.width,
        maxHeight: 90,
        start: 30,
        min: 22,
        step: 2,
      })
    : null;
  const reserved =
    (eyebrowImg ? eyebrowImg.height + 16 : 0) +
    (subImg ? subImg.height + 22 : 0) +
    7 +
    22;
  const headImg = await fitText({
    text: headline,
    font: FONTS.headline,
    color: PHOTO_COLORS.headline,
    width: text.width,
    maxHeight: Math.max(90, text.height - reserved),
    start: frame.headline.start,
    min: frame.headline.min,
    step: 4,
  });

  // Text sits at the bottom of its zone.
  const total = reserved + headImg.height;
  const textTop = text.y + text.height - total;
  let y = textTop;
  const layers = [];
  const placed = [];
  const place = (image) => {
    const box = rect(text.x, y, image.width, image.height);
    if (intersects(box, layout.logoZone) || !inside(box, text))
      throw new BannerError(
        "TEXT_OVERFLOW",
        "Text does not fit the photo square",
      );
    layers.push({ input: image.data, left: text.x, top: y });
    placed.push(box);
    y += image.height;
  };
  if (eyebrowImg) {
    place(eyebrowImg);
    y += 16;
  }
  place(headImg);
  y += 22;
  layers.push({
    input: Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="7"><rect width="100" height="7" rx="3.5" fill="${PHOTO_COLORS.accent}"/></svg>`,
    ),
    left: text.x,
    top: y,
  });
  y += 7 + 22;
  if (subImg) place(subImg);

  const background = await sharp(photo, { limitInputPixels: 50_000_000 })
    .resize(frame.width, frame.height, {
      fit: "cover",
      position: "attention",
    })
    .png()
    .toBuffer();
  const flat = await sharp(background)
    .composite([
      {
        input: photoScrimSvg({
          topScrim: layout.topScrim,
          bottomScrim: Math.max(0, textTop - 170),
          frame,
        }),
      },
      ...layers,
      { input: logoData, left: layout.logo.x, top: layout.logo.y },
    ])
    .png()
    .toBuffer();
  let quality = 90;
  let output = await sharp(flat)
    .flatten({ background: PHOTO_COLORS.scrim })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  while (output.data.length > (frame.maxBytes || MAX_BYTES) && quality > 60) {
    quality -= 10;
    output = await sharp(flat)
      .flatten({ background: PHOTO_COLORS.scrim })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
  }
  if (output.info.width !== frame.width || output.info.height !== frame.height)
    throw new BannerError("LAYOUT_INVALID", "Photo poster has the wrong size");

  return {
    buffer: output.data,
    width: output.info.width,
    height: output.info.height,
    bytes: output.data.length,
    quality,
    format: "jpeg",
    layout: {
      kind: "photo",
      frame:
        frame === PHOTO_FRAMES.reel
          ? "reel"
          : frame === PHOTO_FRAMES.feed
            ? "feed"
            : "square",
      logo: layout.logo,
      logoZone: layout.logoZone,
      text: placed,
      headlineSize: headImg.size,
    },
  };
};

// Checks the bundled font files are present; also reports what fontconfig
// (fc-list) sees, where it exists (the Docker image installs it).
export const checkFonts = async ({ execFileImpl = execFile } = {}) => {
  const missing = [];
  for (const font of Object.values(FONTS)) {
    try {
      const stat = await fs.stat(font.file);
      if (!stat.isFile() || stat.size < 10000) missing.push(font.file);
    } catch {
      missing.push(font.file);
    }
  }
  const fontconfig = await new Promise((resolve) => {
    try {
      execFileImpl(
        "fc-list",
        [":", "family"],
        { timeout: 3000 },
        (error, stdout) => {
          if (error) resolve({ available: false });
          else
            resolve({
              available: true,
              playfair: /Playfair Display/i.test(stdout),
              inter: /\bInter\b/i.test(stdout),
            });
        },
      );
    } catch {
      resolve({ available: false });
    }
  });
  return { ok: missing.length === 0, missing, fontconfig };
};

// Shared with the editorial social layout (src/content/creative/editorial.js).
export { escapeMarkup, fitText, renderText };
