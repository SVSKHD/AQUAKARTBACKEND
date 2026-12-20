import sharp from "sharp";
import { BannerError, FONTS, fitText } from "../lib/banner.js";
import { CREATIVE_VERSION, EDITORIAL_FRAMES, PALETTE } from "./system.js";
import { collectSubjects, estimateSubjects } from "./subjects.js";

// Cinematic creatives (composition v4), composed with sharp.
//
//   +--------------------------------------+
//   | .blurred, darkened copy of the photo.|  back: depth behind the card
//   |  +--------------------------------+  |
//   |  |                    [detail]    |  |  card: the photo, rounded,
//   |  |        PHOTO (85 %+ of the     |  |  with a soft shadow; an
//   |  |        frame), subject-aware   |  |  optional overlapping detail
//   |  |            (A) 10 % watermark  |  |  inset that adds information
//   |  |  ..short local scrim..         |  |
//   |  |  Answer / 2-3 takeaways        |  |  slide 2 (value slides)
//   |  |  ----------------------------  |  |
//   |  |  Headline    aquakart.co.in [L]|  |  info row: headline LEFT,
//   |  +--------------------------------+  |  domain CENTRE, logo RIGHT
//   +--------------------------------------+
//
// Text never covers more than 15 % of the canvas (the sum of the measured
// text boxes); longer content goes to another slide, it is never shrunk
// below the readable minimum. The real logo file is resized with its
// proportions and never redrawn; the watermark is the same file at exactly
// 10 % opacity, centred, behind the text. The layers stay apart so the
// Reel renderer animates the photo, the background and the text while the
// watermark, domain and logo never move.

export const CINEMATIC_VERSION = 4;
export const WATERMARK_OPACITY = 0.1;
export const MAX_TEXT_SHARE = 0.15;
export const MIN_VISUAL_SHARE = 0.85;
export const DOMAIN = "aquakart.co.in";

// Per frame: card margin and radius, logo height cap, type sizes.
export const CINEMATIC_FRAMES = Object.freeze({
  square: Object.freeze({
    ...EDITORIAL_FRAMES.square,
    cardMargin: 30,
    radius: 30,
    pad: 40,
    logoMaxHeight: 84,
    headline: { start: 40, min: 28, maxHeight: 132 },
    lead: { start: 30, min: 24, maxHeight: 112 },
    point: { start: 25, min: 21, maxHeight: 64 },
    domain: 22,
    eyebrow: 18,
    watermarkWidth: 0.5,
  }),
  feed: Object.freeze({
    ...EDITORIAL_FRAMES.feed,
    cardMargin: 32,
    radius: 32,
    pad: 44,
    logoMaxHeight: 92,
    headline: { start: 44, min: 30, maxHeight: 150 },
    lead: { start: 32, min: 25, maxHeight: 124 },
    point: { start: 27, min: 22, maxHeight: 70 },
    domain: 24,
    eyebrow: 19,
    watermarkWidth: 0.5,
  }),
  reel: Object.freeze({
    ...EDITORIAL_FRAMES.reel,
    cardMargin: 36,
    radius: 36,
    pad: 0,
    logoMaxHeight: 112,
    headline: { start: 54, min: 36, maxHeight: 204 },
    lead: { start: 48, min: 34, maxHeight: 236 },
    point: { start: 36, min: 28, maxHeight: 100 },
    domain: 28,
    eyebrow: 24,
    watermarkWidth: 0.56,
  }),
});

const rect = (x, y, width, height) => ({ x, y, width, height });
const inside = (inner, outer) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;
const overlapArea = (a, b) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
const round3 = (v) => Math.round(v * 1000) / 1000;

const hex = (value) => {
  const n = parseInt(value.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
};
const NAVY = hex(PALETTE.navy);
const channel = (c) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ({ r, g, b }) =>
  0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const contrastRatio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// The layout new creatives use: cinematic unless Settings → Social media →
// Picture design asks for the older editorial band.
export const layoutOf = (settings) =>
  settings?.social?.creative?.layout === "editorial"
    ? "editorial"
    : "cinematic";

export const cinematicFrameOf = (id) => {
  const frame = CINEMATIC_FRAMES[typeof id === "string" ? id : id?.id];
  if (!frame)
    throw new BannerError("LAYOUT_INVALID", `Unknown cinematic frame "${id}"`);
  return frame;
};

const blank = (W, H) =>
  sharp({
    create: {
      width: W,
      height: H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  });
const svg = (W, H, body) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${body}</svg>`,
  );
export const roundedMask = (width, height, radius) =>
  svg(
    width,
    height,
    `<rect width="${width}" height="${height}" rx="${radius}" ry="${radius}" fill="#fff"/>`,
  );

// Pure layout: canvas, safe area, card, info row and body column.
export const computeCinematicLayout = ({ frame, logoWidth, logoHeight }) => {
  const { width: W, height: H, cardMargin: m } = frame;
  const vertical = H / W > 1.6;
  const card = rect(m, m, W - 2 * m, H - 2 * m);
  // Text and logo stay inside Instagram's safe area (Reels/Stories) or the
  // card's padding (feed and square).
  const left = Math.max(card.x + frame.pad, Math.round(W * frame.safe.left));
  const right = Math.max(
    W - card.x - card.width + frame.pad,
    Math.round(W * frame.safe.right),
  );
  const top = Math.max(card.y + frame.pad, Math.round(H * frame.safe.top));
  const bottom = Math.max(
    H - card.y - card.height + frame.pad,
    Math.round(H * frame.safe.bottom),
  );
  const safe = rect(left, top, W - left - right, H - top - bottom);
  const rowBottom = safe.y + safe.height;
  const logo = rect(
    safe.x + safe.width - logoWidth,
    rowBottom - logoHeight,
    logoWidth,
    logoHeight,
  );
  const gap = Math.round(W * 0.03);
  const headlineWidth = Math.round(safe.width * (vertical ? 0.5 : 0.48));
  const problems = [];
  if (!inside(logo, safe)) problems.push("logo outside the safe area");
  if (headlineWidth + gap * 2 + logoWidth + 120 > safe.width)
    problems.push("info row too narrow");
  if (problems.length)
    throw new BannerError(
      "LAYOUT_INVALID",
      `Cinematic layout invalid: ${problems.join("; ")}`,
    );
  return {
    canvas: rect(0, 0, W, H),
    card,
    safe,
    rowBottom,
    logo,
    gap,
    headlineWidth,
    vertical,
  };
};

// Where the photo sits in the card: cover-fit, cropped so the subjects
// (or, without them, the busy part of the picture) stay in view and above
// the text. Returns the scale, the offset of the art in the card, and the
// visible crop of the art (pixels).
export const coverCrop = ({
  artWidth,
  artHeight,
  card,
  subjects = [],
  textTop = null,
}) => {
  const cover = Math.max(card.width / artWidth, card.height / artHeight);
  const union = subjects.length
    ? subjects.reduce(
        (u, s) => ({
          x0: Math.min(u.x0, s.x),
          y0: Math.min(u.y0, s.y),
          x1: Math.max(u.x1, s.x + s.width),
          y1: Math.max(u.y1, s.y + s.height),
        }),
        { x0: 1, y0: 1, x1: 0, y1: 0 },
      )
    : { x0: 0.25, y0: 0.15, x1: 0.75, y1: 0.6 };
  const limit = textTop === null ? null : textTop - card.y - 24;
  // A 2:3 photo fills a 9:16 card's whole height, so it can only move up
  // when zoomed a little: up to 35 %, only while the subjects still fit.
  const at = (zoom) => {
    const scale = cover * zoom;
    const w = artWidth * scale;
    const h = artHeight * scale;
    const cx = ((union.x0 + union.x1) / 2) * w;
    const ox = Math.min(
      Math.max(0, Math.round(cx - card.width / 2)),
      Math.round(w - card.width),
    );
    let oy = Math.round(((union.y0 + union.y1) / 2) * h - card.height * 0.42);
    if (limit !== null) {
      const bottomAt = union.y1 * h - oy;
      if (bottomAt > limit) oy += Math.round(bottomAt - limit);
      if (union.y0 * h - oy < 0) oy = Math.round(union.y0 * h);
    }
    oy = Math.min(Math.max(0, oy), Math.round(h - card.height));
    const fits =
      limit === null ||
      (union.y1 * h - oy <= limit + 1 &&
        union.y0 * h - oy >= 0 &&
        (union.x1 - union.x0) * w <= card.width);
    return {
      scale,
      zoom,
      width: Math.round(w),
      height: Math.round(h),
      offsetX: ox,
      offsetY: oy,
      fits,
    };
  };
  for (const zoom of [1, 1.08, 1.16, 1.25, 1.35]) {
    const crop = at(zoom);
    if (crop.fits) return crop;
  }
  return at(1);
};

// A subject box (fractions of the art) on the canvas.
const subjectOnCanvas = (sub, crop, card) =>
  rect(
    card.x + sub.x * crop.width - crop.offsetX,
    card.y + sub.y * crop.height - crop.offsetY,
    sub.width * crop.width,
    sub.height * crop.height,
  );

// How much of each subject the text area covers (0-1).
const subjectFates = (subjects, crop, card, textBox) =>
  subjects.map((sub) => {
    const box = subjectOnCanvas(sub, crop, card);
    const area = Math.max(1, box.width * box.height);
    return {
      kind: sub.kind,
      covered: round3(overlapArea(box, textBox) / area),
    };
  });

const INSET_LIMITS = { face: 0, person: 0.1, product: 0.12, pet: 0.12 };

// The detail inset: a rounded close-up overlapping the card's upper edge,
// right or left, never on a face and barely on a product or pet.
const placeDetailInset = ({ frame, layout, crop, detailBox, subjects }) => {
  const W = frame.width;
  const width = Math.round(W * (layout.vertical ? 0.3 : 0.27));
  const ratio = Math.min(
    1.2,
    Math.max(0.85, detailBox.height / detailBox.width),
  );
  const height = Math.round(width * ratio);
  const y = layout.safe.y + Math.round(frame.height * 0.01);
  const guarded = subjects.map((s) => ({
    kind: s.kind,
    box: subjectOnCanvas(s, crop, layout.card),
  }));
  const detailOnCanvas = subjectOnCanvas(detailBox, crop, layout.card);
  for (const x of [layout.safe.x + layout.safe.width - width, layout.safe.x]) {
    const box = rect(x, y, width, height);
    // Never cover the detail it shows, nor a face.
    if (overlapArea(box, detailOnCanvas) > 0) continue;
    const ok = guarded.every(({ kind, box: g }) => {
      const limit = INSET_LIMITS[kind] ?? 0.25;
      const overlap = overlapArea(box, g);
      return limit === 0
        ? overlap === 0
        : overlap <= g.width * g.height * limit;
    });
    if (ok) return { ...box, side: x === layout.safe.x ? "left" : "right" };
  }
  return null;
};

const insetLayers = async ({ art, artInfo, detailBox, inset, radius }) => {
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
  const crop = await sharp(art)
    .extract({ left: sx, top: sy, width: sw, height: sh })
    .resize(inset.width, inset.height, { fit: "cover", position: "attention" })
    .composite([
      {
        input: roundedMask(inset.width, inset.height, radius),
        blend: "dest-in",
      },
    ])
    .png()
    .toBuffer();
  const pad = 48;
  const shadow = svg(
    inset.width + 2 * pad,
    inset.height + 2 * pad,
    `<defs><filter id="s" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="16"/></filter></defs>
  <rect x="${pad}" y="${pad + 18}" width="${inset.width}" height="${inset.height}" rx="${radius}" fill="#000814" fill-opacity="0.72" filter="url(#s)"/>`,
  );
  const border = svg(
    inset.width,
    inset.height,
    `<rect x="1.5" y="1.5" width="${inset.width - 3}" height="${inset.height - 3}" rx="${radius}" fill="none" stroke="${PALETTE.white}" stroke-opacity="0.75" stroke-width="3"/>`,
  );
  return [
    { input: shadow, left: inset.x - pad, top: inset.y - pad },
    { input: crop, left: inset.x, top: inset.y },
    { input: border, left: inset.x, top: inset.y },
  ];
};

// The watermark: the real logo file resized with its proportions, every
// pixel's alpha multiplied by exactly WATERMARK_OPACITY. Centred on the
// canvas (a little above the middle, behind the photo's subject).
export const watermarkLayer = async ({ logo, frame }) => {
  const { width: W, height: H } = frame;
  const target = Math.round(W * frame.watermarkWidth);
  const { data, info } = await sharp(logo)
    .ensureAlpha()
    .resize({ width: target, height: target, fit: "inside" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const faded = Buffer.from(data);
  for (let i = 3; i < faded.length; i += 4)
    faded[i] = Math.round(data[i] * WATERMARK_OPACITY);
  const mark = await sharp(faded, {
    raw: { width: info.width, height: info.height, channels: 4 },
  })
    .png()
    .toBuffer();
  const box = rect(
    Math.round((W - info.width) / 2),
    Math.round(H * 0.46 - info.height / 2),
    info.width,
    info.height,
  );
  const layer = await blank(W, H)
    .composite([{ input: mark, left: box.x, top: box.y }])
    .png()
    .toBuffer();
  // Measured: the layer's alpha against the source alpha it came from.
  let src = 0;
  let out = 0;
  let maxDiff = 0;
  for (let i = 3; i < data.length; i += 4) {
    src += data[i];
    out += faded[i];
    maxDiff = Math.max(
      maxDiff,
      Math.abs(faded[i] - data[i] * WATERMARK_OPACITY),
    );
  }
  return {
    layer,
    box,
    opacity: src ? round3(out / src) : 0,
    maxAlphaError: Math.round(maxDiff * 100) / 100,
  };
};

// Scrim: a short, local navy shade inside the card behind the text only
// (not a big dark gradient): ramps in above the text, holds under it,
// eases back to a light shade below the info row.
const scrimSvg = ({ frame, layout, textTop, textBottom, strength }) => {
  const { card } = layout;
  const H = frame.height;
  const ramp = Math.round(H * (layout.vertical ? 0.09 : 0.11));
  const y0 = Math.max(card.y, textTop - ramp);
  const span = card.y + card.height - y0;
  const at = (y) => Math.min(1, Math.max(0, (y - y0) / span)).toFixed(4);
  const hold = Math.min(card.y + card.height, textBottom + 10);
  const tail = layout.vertical ? 0.42 : strength;
  return svg(
    frame.width,
    H,
    `<defs><linearGradient id="g" x1="0" y1="${y0}" x2="0" y2="${card.y + card.height}" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="${PALETTE.navy}" stop-opacity="0"/>
    <stop offset="${at(textTop - ramp * 0.45)}" stop-color="${PALETTE.navy}" stop-opacity="${(strength * 0.55).toFixed(3)}"/>
    <stop offset="${at(textTop)}" stop-color="${PALETTE.navy}" stop-opacity="${strength}"/>
    <stop offset="${at(hold)}" stop-color="${PALETTE.navy}" stop-opacity="${strength}"/>
    <stop offset="1" stop-color="${PALETTE.navy}" stop-opacity="${tail}"/>
  </linearGradient>
  <clipPath id="c"><rect x="${card.x}" y="${card.y}" width="${card.width}" height="${card.height}" rx="${frame.radius}"/></clipPath></defs>
  <rect x="${card.x}" y="${y0}" width="${card.width}" height="${span}" fill="url(#g)" clip-path="url(#c)"/>`,
  );
};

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
  const n = info.width * info.height;
  for (let i = 0; i < data.length; i += info.channels) {
    r += data[i];
    g += data[i + 1];
    b += data[i + 2];
  }
  return { r: r / n, g: g / n, b: b / n };
};

const TEXT_COLOUR = {
  eyebrow: PALETTE.cyan,
  headline: PALETTE.white,
  lead: PALETTE.white,
  point: PALETTE.text,
  domain: PALETTE.cyan,
};

// Everything the card shows as text: `lead` is the answer or supporting
// line drawn above the info row, `points` the takeaways.
// content: { eyebrow, headline, lead, points[] }
export const composeCinematicLayers = async ({
  art,
  logo: logoBuffer,
  watermark: watermarkBuffer = null,
  content,
  widthPercent = 16,
  frame: frameId = "feed",
  detailBox = null,
  subjects: subjectList = null,
  productBox = null,
  scrim = 0.8,
}) => {
  const frame = cinematicFrameOf(frameId);
  const { width: W, height: H } = frame;
  const vertical = H / W > 1.6;

  // The real logo, resized with its proportions (never recoloured).
  const logoMeta = await sharp(logoBuffer).metadata();
  const { data: logoData, info: logoInfo } = await sharp(logoBuffer)
    .resize({
      width: Math.round((W * widthPercent) / 100),
      height: frame.logoMaxHeight,
      fit: "inside",
    })
    .png()
    .toBuffer({ resolveWithObject: true });
  const layout = computeCinematicLayout({
    frame,
    logoWidth: logoInfo.width,
    logoHeight: logoInfo.height,
  });
  const { safe, rowBottom, gap } = layout;

  // Info row: eyebrow + headline (left), domain (centre of what is left),
  // logo (right), all bottom-aligned on rowBottom.
  const eyebrowImg = content.eyebrow
    ? await fitText({
        text: String(content.eyebrow).toUpperCase(),
        font: FONTS.eyebrow,
        color: PALETTE.cyan,
        width: layout.headlineWidth,
        maxHeight: Math.round(frame.eyebrow * 1.6),
        start: frame.eyebrow,
        min: frame.eyebrow - 4,
        step: 1,
      })
    : null;
  const headImg = await fitText({
    text: content.headline,
    font: FONTS.headline,
    color: PALETTE.white,
    spacing: 0.02,
    width: layout.headlineWidth,
    maxHeight: frame.headline.maxHeight,
    start: frame.headline.start,
    min: frame.headline.min,
    step: 2,
  });
  const domainImg = await fitText({
    text: DOMAIN,
    font: FONTS.eyebrow,
    color: PALETTE.cyan,
    width: 400,
    maxHeight: 60,
    start: frame.domain,
    min: frame.domain - 4,
    step: 1,
  });
  const eyebrowGap = 10;
  const rowTextHeight =
    (eyebrowImg ? eyebrowImg.height + eyebrowGap : 0) + headImg.height;
  const rowHeight = Math.max(rowTextHeight, logoInfo.height);
  const rowTop = rowBottom - rowHeight;
  const placed = [];
  const textParts = [];
  const add = (id, image, x, y, group) => {
    placed.push({ id, x, y, width: image.width, height: image.height, group });
    textParts.push({ id, group, image, x, y });
  };
  let y = rowBottom - rowTextHeight;
  if (eyebrowImg) {
    add("eyebrow", eyebrowImg, safe.x, y, "row");
    y += eyebrowImg.height + eyebrowGap;
  }
  add("headline", headImg, safe.x, y, "row");
  const logoBox = { ...layout.logo, y: rowBottom - logoInfo.height };
  const domainLeft = safe.x + layout.headlineWidth + gap;
  const domainRight = logoBox.x - gap;
  if (domainRight - domainLeft < domainImg.width)
    throw new BannerError("TEXT_OVERFLOW", "The domain doesn't fit the row");
  const domainBox = rect(
    Math.round((domainLeft + domainRight - domainImg.width) / 2),
    Math.round(rowBottom - logoInfo.height / 2 - domainImg.height / 2),
    domainImg.width,
    domainImg.height,
  );

  // Body above the row: the lead (answer / supporting line) and the
  // takeaways, each with a short aqua dash.
  const RULE_GAP = Math.round(H * (vertical ? 0.018 : 0.022));
  const body = [];
  const leadImg = content.lead
    ? await fitText({
        text: content.lead,
        font: FONTS.headline,
        color: PALETTE.white,
        spacing: 0.04,
        width: safe.width,
        maxHeight: frame.lead.maxHeight,
        start: frame.lead.start,
        min: frame.lead.min,
        step: 2,
      })
    : null;
  if (leadImg) body.push({ id: "lead", image: leadImg, indent: 0 });
  const BULLET = { width: 18, gap: 14 };
  for (const point of (content.points || []).filter(Boolean))
    body.push({
      id: "point",
      indent: BULLET.width + BULLET.gap,
      image: await fitText({
        text: point,
        font: FONTS.subline,
        color: PALETTE.text,
        spacing: 0.06,
        width: safe.width - BULLET.width - BULLET.gap,
        maxHeight: frame.point.maxHeight,
        start: frame.point.start,
        min: frame.point.min,
        step: 1,
      }),
    });
  const BODY_GAP = Math.round(H * (vertical ? 0.012 : 0.014));
  const bodyHeight = body.reduce(
    (sum, b, i) => sum + b.image.height + (i ? BODY_GAP : 0),
    0,
  );
  const hairlineY = rowTop - Math.round(RULE_GAP * 0.9);
  let bodyY = hairlineY - RULE_GAP - bodyHeight;
  const bodyTop = body.length ? bodyY : hairlineY;
  const decoration = [];
  for (const [i, b] of body.entries()) {
    if (i) bodyY += BODY_GAP;
    if (b.id === "point")
      decoration.push({
        part: bodyY,
        input: svg(
          BULLET.width,
          4,
          `<rect width="${BULLET.width}" height="4" rx="2" fill="${PALETTE.aqua}"/>`,
        ),
        left: safe.x,
        top: bodyY + Math.round(b.image.size * 0.62),
      });
    add(b.id, b.image, safe.x + b.indent, bodyY, "body");
    bodyY += b.image.height;
  }
  if (bodyTop < safe.y + H * 0.35)
    throw new BannerError(
      "TEXT_OVERFLOW",
      "The text takes too much of the picture; move some of it to another slide",
    );
  for (const box of placed)
    if (!inside(box, safe))
      throw new BannerError(
        "TEXT_OVERFLOW",
        "Text does not fit inside the safe area",
      );

  // The photo in the card.
  const artInfo = await sharp(art, { limitInputPixels: 50_000_000 }).metadata();
  let subjects = collectSubjects({ subjects: subjectList, productBox });
  const estimated = !subjects.length;
  if (estimated) subjects = await estimateSubjects(art);
  const crop = coverCrop({
    artWidth: artInfo.width,
    artHeight: artInfo.height,
    card: layout.card,
    subjects,
    textTop: bodyTop,
  });
  const { card } = layout;
  const cardPhoto = await sharp(art, { limitInputPixels: 50_000_000 })
    .resize(crop.width, crop.height, { fit: "fill" })
    .extract({
      left: crop.offsetX,
      top: crop.offsetY,
      width: card.width,
      height: card.height,
    })
    .modulate({ brightness: 1.02, saturation: 1.04 })
    .png()
    .toBuffer();
  const cardMask = roundedMask(card.width, card.height, frame.radius);

  // Back: the same photo, blurred and darkened toward navy, plus the card's
  // soft shadow (depth).
  const backBase = await sharp(art, { limitInputPixels: 50_000_000 })
    .resize(W, H, { fit: "cover" })
    .blur(36)
    .modulate({ brightness: 0.62, saturation: 0.85 })
    .png()
    .toBuffer();
  const back = await sharp(backBase)
    .composite([
      {
        input: svg(
          W,
          H,
          `<rect width="${W}" height="${H}" fill="${PALETTE.navy}" fill-opacity="0.5"/>
  <defs><filter id="s" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="22"/></filter></defs>
  <rect x="${card.x}" y="${card.y + 20}" width="${card.width}" height="${card.height}" rx="${frame.radius}" fill="#000814" fill-opacity="0.75" filter="url(#s)"/>`,
        ),
      },
    ])
    .flatten({ background: PALETTE.navy })
    .png()
    .toBuffer();

  // Deco: what sits on the card and never moves with the photo: the local
  // scrim, a hairline over the info row, the card's thin edge, the inset.
  const textBottom = rowBottom;
  const detail =
    detailBox && detailBox.width > 0.05 && detailBox.height > 0.05
      ? detailBox
      : null;
  const inset = detail
    ? placeDetailInset({
        frame,
        layout,
        crop,
        detailBox: detail,
        subjects: subjects.filter((s) => s.kind !== "salient"),
      })
    : null;
  const deco = await blank(W, H)
    .composite([
      {
        input: scrimSvg({
          frame,
          layout,
          textTop: bodyTop,
          textBottom,
          strength: scrim,
        }),
      },
      {
        input: svg(
          W,
          H,
          `<rect x="${safe.x}" y="${hairlineY}" width="${safe.width}" height="1.5" fill="${PALETTE.cyan}" fill-opacity="0.45"/>
  <rect x="${card.x + 0.75}" y="${card.y + 0.75}" width="${card.width - 1.5}" height="${card.height - 1.5}" rx="${frame.radius}" fill="none" stroke="${PALETTE.white}" stroke-opacity="0.16" stroke-width="1.5"/>`,
        ),
      },
      // (the takeaway dashes travel with their text parts)
      ...(inset
        ? await insetLayers({
            art,
            artInfo,
            detailBox: detail,
            inset,
            radius: Math.round(frame.radius * 0.7),
          })
        : []),
    ])
    .png()
    .toBuffer();

  const plate = await sharp(back)
    .composite([
      {
        input: await sharp(cardPhoto)
          .composite([{ input: cardMask, blend: "dest-in" }])
          .png()
          .toBuffer(),
        left: card.x,
        top: card.y,
      },
      { input: deco },
    ])
    .png()
    .toBuffer();

  const wm = await watermarkLayer({
    logo: watermarkBuffer || logoBuffer,
    frame,
  });

  // Text parts as full-frame layers (the Reel staggers them), and merged.
  const partLayers = [];
  const groups = [...body.map((_, i) => `body${i}`), "row"];
  const bodyParts = textParts.filter((p) => p.group === "body");
  for (const [i, part] of bodyParts.entries())
    partLayers.push({
      id: groups[i],
      boxes: [placed.find((b) => b.y === part.y && b.x === part.x)],
      layer: await blank(W, H)
        .composite([
          { input: part.image.data, left: part.x, top: part.y },
          ...(part.id === "point"
            ? decoration
                .filter((d) => d.part === part.y)
                .map(({ input, left, top }) => ({ input, left, top }))
            : []),
        ])
        .png()
        .toBuffer(),
    });
  const rowParts = textParts.filter((p) => p.group === "row");
  partLayers.push({
    id: "row",
    boxes: placed.filter((b) => b.group === "row"),
    layer: await blank(W, H)
      .composite(
        rowParts.map((p) => ({ input: p.image.data, left: p.x, top: p.y })),
      )
      .png()
      .toBuffer(),
  });
  // Reading order for the staggered entrance: the headline row first, then
  // the answer and the points.
  partLayers.unshift(partLayers.pop());
  const text = await blank(W, H)
    .composite(partLayers.map((p) => ({ input: p.layer })))
    .png()
    .toBuffer();

  // Brand: domain + logo, stationary on top.
  const brand = await blank(W, H)
    .composite([
      { input: domainImg.data, left: domainBox.x, top: domainBox.y },
      { input: logoData, left: logoBox.x, top: logoBox.y },
    ])
    .png()
    .toBuffer();

  const textBox = rect(safe.x, bodyTop, safe.width, rowBottom - bodyTop);
  return {
    kind: "cinematic",
    frame,
    back,
    card: { photo: cardPhoto, mask: cardMask, box: card, radius: frame.radius },
    deco,
    plate,
    watermark: wm,
    textParts: partLayers,
    text,
    brand,
    domain: { box: domainBox },
    logo: { data: logoData, info: logoInfo, box: logoBox, zone: logoBox },
    logoMeta,
    layout: { ...layout, textTop: bodyTop, textBottom, hairlineY },
    placed: [...placed, { id: "domain", ...domainBox, group: "brand" }],
    crop,
    subjects,
    subjectsEstimated: estimated,
    fates: subjectFates(subjects, crop, card, textBox),
    inset,
    detail,
    headlineSize: headImg.size,
  };
};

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

// The logo exactly as the file, alpha-composited onto what is behind it,
// against the finished picture: proves it was neither redrawn nor
// recoloured.
const logoIntegrity = async ({ under, logo, output }) => {
  const expected = await sharp(under)
    .composite([{ input: logo.data, left: logo.box.x, top: logo.box.y }])
    .png()
    .toBuffer();
  return regionDiff(output, expected, logo.box);
};

const SUBJECT_LIMITS = { face: 0.05, person: 0.3, product: 0.25, pet: 0.2 };

// Flattens back + card + deco, watermark, text, brand into the final JPEG
// and measures it: text share (<= 15 %), visual share (>= 85 %),
// watermark opacity (10 %), logo integrity, domain present, contrast,
// safe margins, rounded card, subjects kept clear of the text.
export const finishCinematic = async (parts) => {
  const { frame, plate, watermark, text, brand, logo, logoMeta, layout } =
    parts;
  const { width: W, height: H } = frame;
  const under = await sharp(plate)
    .composite([{ input: watermark.layer }, { input: text }])
    .png()
    .toBuffer();
  const flat = await sharp(under)
    .composite([{ input: brand }])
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
      "Cinematic image has the wrong size",
    );

  const canvasArea = W * H;
  const textArea = parts.placed.reduce((s, b) => s + b.width * b.height, 0);
  const textShare = round3(textArea / canvasArea);
  // The photograph (sharp card plus the overlapping inset) against the
  // canvas, minus what text covers on it.
  const cardArea = layout.card.width * layout.card.height;
  const brandArea =
    logo.box.width * logo.box.height +
    parts.domain.box.width * parts.domain.box.height;
  // 85:15 is picture against text: everything but the text boxes is
  // photograph (the rounded card and the same photo blurred around it). The
  // brand row (real logo + domain) is required on every frame, so it is
  // reported (brandShare) but not charged to the text budget; cardShare is
  // the sharp card alone.
  const visualShare = round3((canvasArea - textArea) / canvasArea);
  const brandShare = round3(brandArea / canvasArea);
  const cardShare = round3(cardArea / canvasArea);
  const plateWithMark = await sharp(plate)
    .composite([{ input: watermark.layer }])
    .png()
    .toBuffer();
  const contrast = [];
  for (const box of parts.placed) {
    const behind = await meanColour(plateWithMark, box);
    contrast.push({
      id: box.id,
      ratio:
        Math.round(contrastRatio(hex(TEXT_COLOUR[box.id]), behind) * 100) / 100,
      min: 4.5,
    });
  }
  const logoDiff = await logoIntegrity({ under, logo, output: output.data });
  const logoRatio = logo.info.width / logo.info.height;
  const sourceRatio = logoMeta.width / logoMeta.height;
  const aspectDrift = Math.abs(logoRatio / sourceRatio - 1);
  const marginsOk =
    parts.placed.every((b) => inside(b, layout.safe)) &&
    inside(logo.box, layout.safe);
  const hidden = parts.fates.filter(
    (f) => f.covered > (SUBJECT_LIMITS[f.kind] ?? 1),
  );
  // Rounded corners: the card's corner pixel shows the back, not the photo.
  const corner = await meanColour(output.data, {
    x: layout.card.x + 1,
    y: layout.card.y + 1,
    width: 3,
    height: 3,
  });
  const backCorner = await meanColour(parts.back, {
    x: layout.card.x + 1,
    y: layout.card.y + 1,
    width: 3,
    height: 3,
  });
  const cornerDiff =
    (Math.abs(corner.r - backCorner.r) +
      Math.abs(corner.g - backCorner.g) +
      Math.abs(corner.b - backCorner.b)) /
    3;

  return {
    buffer: output.data,
    width: W,
    height: H,
    bytes: output.data.length,
    quality,
    format: "jpeg",
    layout: {
      kind: "editorial",
      style: "cinematic",
      version: CREATIVE_VERSION,
      composition: CINEMATIC_VERSION,
      frame: frame.id,
      logo: logo.box,
      logoZone: logo.zone,
      domain: parts.domain.box,
      watermark: watermark.box,
      card: { ...layout.card, radius: frame.radius },
      text: parts.placed,
      headlineSize: parts.headlineSize,
      safe: layout.safe,
      inset: parts.inset,
      metrics: {
        textShare,
        visualShare,
        cardShare,
        textTop: round3(layout.textTop / H),
        subjects: parts.fates,
        subjectsEstimated: parts.subjectsEstimated,
      },
      // Slide Reels move the photo inside the card (the layers stay apart).
      // A single-picture Reel can only zoom a band of the flat picture: the
      // photo above the text, so the words, domain and logo stay still.
      motionArea: {
        y: layout.card.y,
        height: Math.max(0, layout.textTop - 24 - layout.card.y),
        card: true,
      },
    },
    checks: {
      logo: {
        meanDiff: Math.round(logoDiff * 100) / 100,
        aspectDrift: Math.round(aspectDrift * 10000) / 10000,
        ok:
          logoDiff <= 6 && aspectDrift <= 0.02 && inside(logo.box, layout.safe),
      },
      contrast: {
        items: contrast,
        ok: contrast.every((c) => c.ratio >= c.min),
      },
      safeMargins: { ok: marginsOk },
      textShare: {
        value: textShare,
        max: MAX_TEXT_SHARE,
        ok: textShare <= MAX_TEXT_SHARE,
      },
      visualShare: {
        value: visualShare,
        card: cardShare,
        brand: brandShare,
        min: MIN_VISUAL_SHARE,
        ok: visualShare >= MIN_VISUAL_SHARE && cardShare >= MIN_VISUAL_SHARE,
      },
      watermark: {
        opacity: watermark.opacity,
        maxAlphaError: watermark.maxAlphaError,
        ok:
          Math.abs(watermark.opacity - WATERMARK_OPACITY) <= 0.005 &&
          watermark.maxAlphaError <= 0.5,
      },
      domain: {
        text: DOMAIN,
        ok: inside(parts.domain.box, layout.safe),
      },
      corners: { diff: Math.round(cornerDiff), ok: cornerDiff <= 6 },
      inset: parts.detail ? (parts.inset ? "placed" : "dropped") : "none",
      subjects: {
        clear: hidden.length === 0,
        hidden: hidden.map((f) => `${f.kind} ${Math.round(f.covered * 100)}%`),
      },
    },
  };
};

export const renderCinematic = async (options) =>
  finishCinematic(await composeCinematicLayers(options));

// Validate-stage rows for the cinematic checks (on top of the logo,
// contrast and margin rows every editorial picture has).
export const cinematicCheckRows = (rendered, label) => {
  const c = rendered?.checks;
  if (!c?.textShare) return [];
  return [
    {
      id: `${label}_text_share`,
      ok: c.textShare.ok,
      detail: `${label}: text covers ${Math.round(c.textShare.value * 1000) / 10}% of the picture (at most ${MAX_TEXT_SHARE * 100}%)`,
    },
    {
      id: `${label}_visual_share`,
      ok: c.visualShare.ok,
      detail: `${label}: the photograph fills ${Math.round(c.visualShare.value * 1000) / 10}% (sharp card ${Math.round((c.visualShare.card ?? 0) * 1000) / 10}%; at least ${MIN_VISUAL_SHARE * 100}%)`,
    },
    {
      id: `${label}_watermark`,
      ok: c.watermark.ok,
      detail: `${label}: logo watermark at ${Math.round(c.watermark.opacity * 1000) / 10}% opacity (exactly 10%)`,
    },
    {
      id: `${label}_domain`,
      ok: c.domain.ok,
      detail: `${label}: ${DOMAIN} in the info row`,
    },
    {
      id: `${label}_corners`,
      ok: c.corners.ok,
      detail: `${label}: rounded photo card rendered`,
    },
  ];
};
