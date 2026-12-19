import sharp from "sharp";
import { BannerError, FONTS, fitText } from "../lib/banner.js";
import { CREATIVE_VERSION, EDITORIAL_FRAMES, PALETTE } from "./system.js";

// Editorial social layout (creative system v2), composed with sharp:
//
//   +--------------------------------------+
//   |  artwork (cinematic, full width)     |  visual area
//   |                  +---------+         |
//   |                  | detail  |         |  optional inset cut from
//   |                  +---------+         |  the same artwork
//   |  ...fades into deep navy...          |
//   |  EYEBROW                             |
//   |  Headline in serif          [ LOGO ] |  content band
//   |  ---                                 |
//   |  Supporting text                     |
//   +--------------------------------------+
//
// The logo is the real file (never redrawn), resized with its proportions
// and placed with its clear space; nothing else enters that zone. No opaque
// boxes behind the text: the artwork fades into the navy background. Every
// render reports its own checks (logo integrity, text contrast, safe
// margins) for the validate stage.

const rect = (x, y, width, height) => ({ x, y, width, height });
const intersects = (a, b) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;
const inside = (inner, outer) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;
const overlapArea = (a, b) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const hex = (value) => {
  const n = parseInt(value.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
};
const NAVY = hex(PALETTE.navy);

// WCAG relative luminance and contrast ratio.
const channel = (c) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
export const luminance = ({ r, g, b }) =>
  0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
export const contrastRatio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

export const frameOf = (id) => {
  const frame = EDITORIAL_FRAMES[id];
  if (!frame) throw new BannerError("LAYOUT_INVALID", `Unknown frame "${id}"`);
  return frame;
};

// Pure layout: safe rectangle, content band, logo and its zone, text column,
// visual area and the fade. Text is measured later inside `text`.
export const computeEditorialLayout = ({
  frame,
  logoWidth,
  logoHeight,
  clearSpaceRatio,
}) => {
  const { width: W, height: H, margin } = frame;
  const top = Math.max(margin, Math.round(H * frame.safe.top));
  const left = Math.max(margin, Math.round(W * frame.safe.left));
  const right = Math.max(margin, Math.round(W * frame.safe.right));
  const bottom = Math.max(margin, Math.round(H * frame.safe.bottom));
  const safe = rect(left, top, W - left - right, H - top - bottom);
  const band = rect(left, H - bottom - frame.band, safe.width, frame.band);
  const clear = Math.ceil(logoHeight * clearSpaceRatio);
  const logo = rect(
    band.x + band.width - clear - logoWidth,
    band.y + clear,
    logoWidth,
    logoHeight,
  );
  const logoZone = rect(
    logo.x - clear,
    logo.y - clear,
    logoWidth + 2 * clear,
    logoHeight + 2 * clear,
  );
  const gap = Math.round(W * 0.03);
  const text = rect(band.x, band.y, logoZone.x - gap - band.x, band.height);
  // Pure navy from fadeEnd down; the artwork fades in over fadeLength above.
  const fadeEnd = band.y - Math.round(H * 0.02);
  const fadeLength = Math.round(H * 0.2);
  const fadeStart = fadeEnd - fadeLength;
  const visual = rect(0, 0, W, fadeEnd);
  const canvas = rect(0, 0, W, H);
  const problems = [];
  if (!inside(logoZone, canvas)) problems.push("logo zone leaves the canvas");
  if (!inside(logo, safe)) problems.push("logo outside the safe area");
  if (intersects(logoZone, text)) problems.push("text enters the logo zone");
  if (text.width < W * 0.45) problems.push("headline column too narrow");
  if (fadeStart < H * 0.3) problems.push("visual area too small");
  if (problems.length)
    throw new BannerError(
      "LAYOUT_INVALID",
      `Editorial layout invalid: ${problems.join("; ")}`,
    );
  return {
    canvas,
    safe,
    band,
    logo,
    logoZone,
    clear,
    text,
    visual,
    fadeStart,
    fadeEnd,
  };
};

// Where the artwork goes: scaled to cover the width, moved up so the
// products (frame.focus of its height) sit above the fade, and taller when
// needed so it always reaches the fade's end.
export const placeArtwork = ({ artWidth, artHeight, frame, layout }) => {
  let scale = frame.width / artWidth;
  if (artHeight * scale < layout.fadeEnd) scale = layout.fadeEnd / artHeight;
  const width = Math.round(artWidth * scale);
  const height = Math.round(artHeight * scale);
  const focusTop = frame.focus.top * height;
  const focusBottom = frame.focus.bottom * height;
  const target = layout.fadeStart + (layout.fadeEnd - layout.fadeStart) * 0.2;
  // The top of the products never leaves the canvas (they may reach into
  // the fade rather than lose their top).
  const topBound = Math.round(frame.height * 0.03);
  let y = Math.round(target - focusBottom);
  y = Math.max(y, Math.round(topBound - focusTop));
  y = Math.min(0, Math.max(y, layout.fadeEnd - height));
  const x = Math.round((frame.width - width) / 2);
  return { x, y, width, height, scale };
};

const fadeSvg = ({ frame, layout }) => {
  const { width: W, height: H } = frame;
  const { fadeStart, fadeEnd } = layout;
  const topShade = Math.round(H * 0.16);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="top" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${PALETTE.navy}" stop-opacity="0.45"/>
      <stop offset="1" stop-color="${PALETTE.navy}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${PALETTE.navy}" stop-opacity="0"/>
      <stop offset="0.55" stop-color="${PALETTE.navy}" stop-opacity="0.72"/>
      <stop offset="1" stop-color="${PALETTE.navy}" stop-opacity="1"/>
    </linearGradient>
    <radialGradient id="vignette" cx="0.5" cy="0.38" r="0.75">
      <stop offset="0.6" stop-color="${PALETTE.navy}" stop-opacity="0"/>
      <stop offset="1" stop-color="${PALETTE.navy}" stop-opacity="0.5"/>
    </radialGradient>
  </defs>
  <rect width="${W}" height="${fadeEnd}" fill="url(#vignette)"/>
  <rect width="${W}" height="${topShade}" fill="url(#top)"/>
  <rect y="${fadeStart}" width="${W}" height="${fadeEnd - fadeStart}" fill="url(#fade)"/>
  <rect y="${fadeEnd}" width="${W}" height="${H - fadeEnd}" fill="${PALETTE.navy}"/>
</svg>`);
};

// Detail inset: a crop of the artwork (box in 0-1 fractions of the art),
// in the lower part of the visual area, beside the product, never over the
// band. Returns null when it can't be placed without covering the product.
export const placeInset = ({
  frame,
  layout,
  placement,
  detailBox,
  productBox,
}) => {
  if (!detailBox) return null;
  const width = Math.round(frame.width * (frame.id === "reel" ? 0.36 : 0.32));
  const ratio = Math.min(
    1.25,
    Math.max(
      0.8,
      (detailBox.height * placement.height) /
        (detailBox.width * placement.width),
    ),
  );
  const height = Math.round(width * ratio);
  const y = layout.fadeEnd - height - Math.round(frame.height * 0.04);
  if (y < layout.safe.y) return null;
  const product = productBox
    ? rect(
        placement.x + productBox.x * placement.width,
        placement.y + productBox.y * placement.height,
        productBox.width * placement.width,
        productBox.height * placement.height,
      )
    : null;
  const productArea = product ? product.width * product.height : 0;
  for (const x of [layout.safe.x + layout.safe.width - width, layout.safe.x]) {
    const box = rect(x, y, width, height);
    if (!product || overlapArea(box, product) <= productArea * 0.12)
      return { ...box, side: x === layout.safe.x ? "left" : "right" };
  }
  return null;
};

const validBox = (box) =>
  box &&
  [box.x, box.y, box.width, box.height].every(
    (v) => typeof v === "number" && Number.isFinite(v),
  ) &&
  box.x >= 0 &&
  box.y >= 0 &&
  box.width > 0.05 &&
  box.height > 0.05 &&
  box.x + box.width <= 1.001 &&
  box.y + box.height <= 1.001;

const insetLayers = async ({ art, artInfo, detailBox, inset }) => {
  const sx = Math.round(detailBox.x * artInfo.width);
  const sy = Math.round(detailBox.y * artInfo.height);
  const sw = Math.max(
    64,
    Math.min(artInfo.width - sx, Math.round(detailBox.width * artInfo.width)),
  );
  const sh = Math.max(
    64,
    Math.min(
      artInfo.height - sy,
      Math.round(detailBox.height * artInfo.height),
    ),
  );
  const radius = 10;
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${inset.width}" height="${inset.height}"><rect width="${inset.width}" height="${inset.height}" rx="${radius}" ry="${radius}"/></svg>`,
  );
  const crop = await sharp(art)
    .extract({ left: sx, top: sy, width: sw, height: sh })
    .resize(inset.width, inset.height, { fit: "cover", position: "attention" })
    .modulate({ brightness: 1.02 })
    .composite([{ input: mask, blend: "dest-in" }])
    .png()
    .toBuffer();
  const pad = 40;
  const shadow =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${inset.width + 2 * pad}" height="${inset.height + 2 * pad}">
  <defs><filter id="s" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter></defs>
  <rect x="${pad}" y="${pad + 16}" width="${inset.width}" height="${inset.height}" rx="${radius}" fill="#000814" fill-opacity="0.7" filter="url(#s)"/>
</svg>`);
  const border =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${inset.width}" height="${inset.height}">
  <rect x="1.5" y="1.5" width="${inset.width - 3}" height="${inset.height - 3}" rx="${radius}" fill="none" stroke="${PALETTE.cyan}" stroke-opacity="0.55" stroke-width="3"/>
</svg>`);
  return [
    { input: shadow, left: inset.x - pad, top: inset.y - pad },
    { input: crop, left: inset.x, top: inset.y },
    { input: border, left: inset.x, top: inset.y },
  ];
};

// Mean colour of a region of a raw RGB(A) image.
const meanColour = async (buffer, box) => {
  const { data, info } = await sharp(buffer)
    .extract({
      left: Math.max(0, Math.round(box.x)),
      top: Math.max(0, Math.round(box.y)),
      width: Math.max(1, Math.round(box.width)),
      height: Math.max(1, Math.round(box.height)),
    })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let r = 0;
  let g = 0;
  let b = 0;
  const pixels = info.width * info.height;
  for (let i = 0; i < data.length; i += info.channels) {
    r += data[i];
    g += data[i + 1];
    b += data[i + 2];
  }
  return { r: r / pixels, g: g / pixels, b: b / pixels };
};

// Mean absolute difference (0-255) between two same-sized regions.
const regionDiff = async (a, b, box) => {
  const read = (buffer) =>
    sharp(buffer)
      .extract({
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
      })
      .removeAlpha()
      .raw()
      .toBuffer();
  const [x, y] = await Promise.all([read(a), read(b)]);
  let sum = 0;
  for (let i = 0; i < x.length; i += 1) sum += Math.abs(x[i] - y[i]);
  return sum / x.length;
};

const MIN_CONTRAST = {
  eyebrow: 4.5,
  headline: 4.5,
  subline: 4.5,
  point: 4.5,
  cta: 4.5,
};
const TEXT_COLOUR = {
  eyebrow: PALETTE.cyan,
  headline: PALETTE.white,
  subline: PALETTE.text,
  point: PALETTE.text,
  cta: PALETTE.cyan,
};

const svgBox = (width, height, body) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`,
  );

// The layers of one editorial picture, kept apart so a Reel can animate
// them: `plate` (artwork, fade and inset on navy, full frame), `text`
// (transparent full frame with the eyebrow, headline, rule and supporting
// text) and `logo` (the real file, resized with its proportions, and where
// it goes). `content` is { eyebrow, headline, subline, points[], cta }.
// `anchor`: "balanced" places the text block a little below the band's top
// (single pictures); "top" starts it at the band's top so every slide of a
// Reel puts its headline, and the logo, in the same place. `logoTop`
// overrides the logo's top (slides share the first slide's).
export const composeEditorialLayers = async ({
  art,
  logo: logoBuffer,
  content,
  widthPercent,
  clearSpaceRatio,
  frame: frameId = "feed",
  detailBox = null,
  productBox = null,
  anchor = "balanced",
  logoTop: fixedLogoTop = null,
}) => {
  const frame = typeof frameId === "string" ? frameOf(frameId) : frameId;
  const { width: W, height: H } = frame;
  const { eyebrow, headline, subline } = content;
  const points = (content.points || []).filter(Boolean);
  const cta = content.cta || null;
  const compact = frame.id === "square";

  // The real logo, resized with its proportions (never recoloured).
  const logoMeta = await sharp(logoBuffer).metadata();
  const logoWidth = Math.round((W * widthPercent) / 100);
  const { data: logoData, info: logoInfo } = await sharp(logoBuffer)
    .resize({ width: logoWidth, fit: "inside", withoutEnlargement: false })
    .png()
    .toBuffer({ resolveWithObject: true });
  const layout = computeEditorialLayout({
    frame,
    logoWidth: logoInfo.width,
    logoHeight: logoInfo.height,
    clearSpaceRatio,
  });

  // Text, measured inside the column.
  const { text } = layout;
  const eyebrowImg = eyebrow
    ? await fitText({
        text: eyebrow.toUpperCase(),
        font: FONTS.eyebrow,
        color: PALETTE.cyan,
        width: text.width,
        maxHeight: 44,
        start: compact ? 22 : 24,
        min: 16,
        step: 2,
      })
    : null;
  const subImg = subline
    ? await fitText({
        text: subline,
        font: FONTS.subline,
        color: PALETTE.text,
        width: text.width,
        maxHeight: frame.sublineMaxHeight || (compact ? 76 : 96),
        start: compact ? 26 : 30,
        min: 20,
        step: 2,
      })
    : null;
  // Points: a short aqua dash and the text, one block per point.
  const BULLET = { width: 18, gap: 16 };
  const pointWidth = text.width - BULLET.width - BULLET.gap;
  const pointImgs = [];
  for (const point of points)
    pointImgs.push(
      await fitText({
        text: point,
        font: FONTS.subline,
        color: PALETTE.text,
        width: pointWidth,
        maxHeight: 84,
        start: 29,
        min: 21,
        step: 2,
      }),
    );
  const ctaImg = cta
    ? await fitText({
        text: cta,
        font: FONTS.eyebrow,
        color: PALETTE.cyan,
        width: text.width,
        maxHeight: 40,
        start: 24,
        min: 18,
        step: 2,
      })
    : null;
  const RULE = { width: 72, height: 4, gapAbove: 20, gapBelow: 18 };
  const eyebrowGap = 14;
  const POINT_GAP = 14;
  const CTA_GAP = 22;
  const reserved =
    (eyebrowImg ? eyebrowImg.height + eyebrowGap : 0) +
    RULE.gapAbove +
    RULE.height +
    RULE.gapBelow +
    (subImg ? subImg.height : 0) +
    pointImgs.reduce(
      (sum, img, i) => sum + img.height + (i ? POINT_GAP : 0),
      0,
    ) +
    (subImg && pointImgs.length ? POINT_GAP : 0) +
    (ctaImg ? CTA_GAP + ctaImg.height : 0);
  const headImg = await fitText({
    text: headline,
    font: FONTS.headline,
    color: PALETTE.white,
    spacing: 0,
    width: text.width,
    maxHeight: Math.max(80, text.height - reserved),
    start: frame.headline.start,
    min: frame.headline.min,
    step: 4,
  });

  // Text block: a little below the band's top (balanced) or at its top.
  const total = reserved + headImg.height;
  let y =
    anchor === "top"
      ? text.y
      : text.y + Math.max(0, Math.round((text.height - total) * 0.35));
  const layers = [];
  const placed = [];
  const place = (image, id, x = text.x, column = text) => {
    const box = rect(x, y, image.width, image.height);
    if (!inside(box, column) || !inside(box, text))
      throw new BannerError(
        "TEXT_OVERFLOW",
        "Text does not fit the content band",
      );
    layers.push({ input: image.data, left: x, top: y });
    placed.push({ id, ...box });
    y += image.height;
  };
  if (eyebrowImg) {
    place(eyebrowImg, "eyebrow");
    y += eyebrowGap;
  }
  const headTop = y;
  place(headImg, "headline");
  y += RULE.gapAbove;
  layers.push({
    input: svgBox(
      RULE.width,
      RULE.height,
      `<rect width="${RULE.width}" height="${RULE.height}" rx="2" fill="${PALETTE.aqua}"/>`,
    ),
    left: text.x,
    top: y,
  });
  y += RULE.height + RULE.gapBelow;
  if (subImg) place(subImg, "subline");
  pointImgs.forEach((img, i) => {
    if (i || subImg) y += POINT_GAP;
    const lineCentre = Math.round(img.size * 0.56);
    layers.push({
      input: svgBox(
        BULLET.width,
        4,
        `<rect width="${BULLET.width}" height="4" rx="2" fill="${PALETTE.aqua}"/>`,
      ),
      left: text.x,
      top: y + Math.max(0, lineCentre - 2),
    });
    place(img, "point", text.x + BULLET.width + BULLET.gap);
  });
  if (ctaImg) {
    y += CTA_GAP;
    place(ctaImg, "cta");
  }

  // Logo: top of the logo with the headline's top, kept inside the band
  // (or the shared position of a Reel's slides).
  const logoTop =
    fixedLogoTop ??
    Math.min(
      Math.max(layout.band.y + layout.clear, headTop + 4),
      layout.band.y + layout.band.height - layout.clear - logoInfo.height,
    );
  const logo = { ...layout.logo, y: logoTop };
  const logoZone = { ...layout.logoZone, y: logoTop - layout.clear };
  for (const box of placed)
    if (intersects(box, logoZone))
      throw new BannerError("TEXT_OVERFLOW", "Text enters the logo zone");

  // Artwork, fade and optional inset.
  const artInfo = await sharp(art, { limitInputPixels: 50_000_000 }).metadata();
  const placement = placeArtwork({
    artWidth: artInfo.width,
    artHeight: artInfo.height,
    frame,
    layout,
  });
  const detail = validBox(detailBox) ? detailBox : null;
  const product = validBox(productBox) ? productBox : null;
  const inset = detail
    ? placeInset({
        frame,
        layout,
        placement,
        detailBox: detail,
        productBox: product,
      })
    : null;
  const artLayer = await sharp(art, { limitInputPixels: 50_000_000 })
    .resize(placement.width, placement.height, { fit: "fill" })
    .png()
    .toBuffer();
  // Crop the placed artwork to the canvas (it may extend beyond it).
  const visibleTop = Math.max(0, -placement.y);
  const visibleLeft = Math.max(0, -placement.x);
  const artVisible = await sharp(artLayer)
    .extract({
      left: visibleLeft,
      top: visibleTop,
      width: Math.min(W, placement.width - visibleLeft),
      height: Math.min(
        H - Math.max(0, placement.y),
        placement.height - visibleTop,
      ),
    })
    .toBuffer();

  const plate = await sharp({
    create: {
      width: W,
      height: H,
      channels: 4,
      background: { ...NAVY, alpha: 1 },
    },
  })
    .composite([
      {
        input: artVisible,
        left: Math.max(0, placement.x),
        top: Math.max(0, placement.y),
      },
      { input: fadeSvg({ frame, layout }) },
      ...(inset
        ? await insetLayers({ art, artInfo, detailBox: detail, inset })
        : []),
    ])
    .png()
    .toBuffer();
  const textLayer = await sharp({
    create: {
      width: W,
      height: H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(layers)
    .png()
    .toBuffer();

  return {
    frame,
    plate,
    text: textLayer,
    logo: { data: logoData, info: logoInfo, box: logo, zone: logoZone },
    logoMeta,
    layout,
    placed,
    placement,
    inset,
    detail,
    headlineSize: headImg.size,
  };
};

// Flattens the layers into the final JPEG and measures it: logo pixels
// against the real file, text contrast against what is behind it, safe
// margins.
export const finishEditorial = async (parts) => {
  const { frame, plate, text, logo, logoMeta, layout, placed } = parts;
  const { width: W, height: H } = frame;
  const flat = await sharp(plate)
    .composite([
      { input: text },
      { input: logo.data, left: logo.box.x, top: logo.box.y },
    ])
    .png()
    .toBuffer();

  let quality = 92;
  const encode = (q) =>
    sharp(flat)
      .flatten({ background: PALETTE.navy })
      .jpeg({ quality: q, mozjpeg: true, chromaSubsampling: "4:4:4" })
      .toBuffer({ resolveWithObject: true });
  let output = await encode(quality);
  while (output.data.length > frame.maxBytes && quality > 62) {
    quality -= 6;
    output = await encode(quality);
  }
  if (output.info.width !== W || output.info.height !== H)
    throw new BannerError(
      "LAYOUT_INVALID",
      "Editorial image has the wrong size",
    );

  const logoDiff = await regionDiff(output.data, flat, logo.box);
  const logoRatio = logo.info.width / logo.info.height;
  const sourceRatio = logoMeta.width / logoMeta.height;
  const contrast = [];
  for (const box of placed) {
    const behind = await meanColour(plate, box);
    contrast.push({
      id: box.id,
      ratio:
        Math.round(contrastRatio(hex(TEXT_COLOUR[box.id]), behind) * 100) / 100,
      min: MIN_CONTRAST[box.id],
    });
  }
  const textInsideSafe = placed.every((box) => inside(box, layout.safe));
  const logoInsideSafe = inside(logo.box, layout.safe);

  return {
    buffer: output.data,
    width: output.info.width,
    height: output.info.height,
    bytes: output.data.length,
    quality,
    format: "jpeg",
    layout: {
      kind: "editorial",
      version: CREATIVE_VERSION,
      frame: frame.id,
      logo: logo.box,
      logoZone: logo.zone,
      text: placed,
      headlineSize: parts.headlineSize,
      band: layout.band,
      safe: layout.safe,
      art: parts.placement,
      inset: parts.inset,
      // The area a Reel may zoom: artwork only, above the text and logo.
      motionArea: { y: 0, height: layout.fadeEnd },
    },
    checks: {
      logo: {
        meanDiff: Math.round(logoDiff * 100) / 100,
        aspectDrift:
          Math.round(Math.abs(logoRatio / sourceRatio - 1) * 10000) / 10000,
        ok:
          logoDiff <= 8 &&
          Math.abs(logoRatio / sourceRatio - 1) <= 0.02 &&
          logoInsideSafe,
      },
      contrast: {
        items: contrast,
        ok: contrast.every((c) => c.ratio >= c.min),
      },
      safeMargins: { ok: textInsideSafe && logoInsideSafe },
      inset: parts.detail
        ? parts.inset
          ? "placed"
          : "dropped (it would cover the product)"
        : "none",
    },
  };
};

export const renderEditorial = async ({
  art,
  logo,
  eyebrow,
  headline,
  subline,
  widthPercent,
  clearSpaceRatio,
  frame = "feed",
  detailBox = null,
  productBox = null,
}) =>
  finishEditorial(
    await composeEditorialLayers({
      art,
      logo,
      content: { eyebrow, headline, subline },
      widthPercent,
      clearSpaceRatio,
      frame,
      detailBox,
      productBox,
    }),
  );
