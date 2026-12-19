import sharp from "sharp";

// Subjects of a picture and where the artwork goes so they stay clear of the
// dark fade (creative composition v3).
//
// A subject is { kind, x, y, width, height } in fractions of the artwork.
// The visual check returns them (faces, people, pets, products, other key
// things); older verdicts only have the hero product box. When there is
// nothing at all, a coarse local estimate of the detailed area stands in.
// Each kind has a weight: a covered face costs far more than a covered
// body or background.

export const SUBJECT_KINDS = Object.freeze([
  "face",
  "person",
  "pet",
  "product",
  "other",
]);

const WEIGHTS = Object.freeze({
  face: 5,
  product: 3,
  pet: 2.5,
  person: 1.2,
  other: 1,
  salient: 1,
});

// How much of a subject may be cut off by the canvas edges before it
// counts. Bodies may lose their feet; faces and products may not.
const CROP_WEIGHTS = Object.freeze({
  face: 8,
  product: 4,
  pet: 1.5,
  person: 0.8,
  other: 0.5,
  salient: 0.8,
});

const finite = (v) => typeof v === "number" && Number.isFinite(v);

export const validSubject = (s) =>
  s &&
  [s.x, s.y, s.width, s.height].every(finite) &&
  s.x >= -0.001 &&
  s.y >= -0.001 &&
  s.width > 0.01 &&
  s.height > 0.01 &&
  s.x + s.width <= 1.001 &&
  s.y + s.height <= 1.001;

const clampBox = (s) => {
  const x = Math.max(0, s.x);
  const y = Math.max(0, s.y);
  return {
    x,
    y,
    width: Math.min(1 - x, s.width),
    height: Math.min(1 - y, s.height),
  };
};

// The subjects to protect, from the check's list plus the hero product box
// (when the list doesn't already hold a product there). Unknown kinds count
// as "other".
export const collectSubjects = ({ subjects = null, productBox = null }) => {
  const list = [];
  for (const s of Array.isArray(subjects) ? subjects : []) {
    if (!validSubject(s)) continue;
    const kind = SUBJECT_KINDS.includes(s.kind) ? s.kind : "other";
    list.push({ kind, ...clampBox(s) });
  }
  if (validSubject(productBox) && !list.some((s) => s.kind === "product"))
    list.push({ kind: "product", ...clampBox(productBox) });
  return list.slice(0, 10);
};

// Coarse estimate of where the detail is, for pictures without boxes: the
// area holding most of the edge energy and colour, as one "salient"
// subject. Deliberately simple and deterministic; it only has to keep the
// busy part of a picture out of the fade.
export const estimateSubjects = async (art) => {
  const COLS = 48;
  const { data, info } = await sharp(art, { limitInputPixels: 50_000_000 })
    .rotate()
    .resize({ width: COLS })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  if (w < 4 || h < 4) return [];
  const lum = new Float32Array(w * h);
  const sat = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    const r = data[i * c];
    const g = data[i * c + 1];
    const b = data[i * c + 2];
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    const max = Math.max(r, g, b);
    sat[i] = max ? (max - Math.min(r, g, b)) / max : 0;
  }
  const energy = new Float32Array(w * h);
  let total = 0;
  for (let y = 1; y < h - 1; y += 1)
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const gx = lum[i + 1] - lum[i - 1];
      const gy = lum[i + w] - lum[i - w];
      const e = Math.hypot(gx, gy) * (0.6 + sat[i]);
      energy[i] = e;
      total += e;
    }
  if (total <= 0) return [];
  // Rows and columns holding the middle 80 % of the energy.
  const span = (count, at) => {
    const profile = new Float32Array(count);
    for (let y = 0; y < h; y += 1)
      for (let x = 0; x < w; x += 1) profile[at(x, y)] += energy[y * w + x];
    let acc = 0;
    let from = 0;
    let to = count - 1;
    for (let k = 0; k < count; k += 1) {
      acc += profile[k];
      if (acc < total * 0.1) from = k + 1;
      if (acc <= total * 0.9) to = k + 1;
    }
    return [Math.min(from, count - 1), Math.max(Math.min(to, count - 1), from)];
  };
  const [y0, y1] = span(h, (x, y) => y);
  const [x0, x1] = span(w, (x) => x);
  return [
    {
      kind: "salient",
      x: x0 / w,
      y: y0 / h,
      width: (x1 - x0 + 1) / w,
      height: (y1 - y0 + 1) / h,
    },
  ];
};

// Overlay opacity of the fade at canvas row y (0 = picture shows fully,
// 1 = solid navy). Smooth (smootherstep) from fadeStart to fadeEnd, where
// it reaches `textOpacity`, then on to solid navy at `solidAt`.
export const overlayAt = (y, fade) => {
  const { fadeStart, fadeEnd, textOpacity, solidAt } = fade;
  if (y <= fadeStart) return 0;
  if (y < fadeEnd) {
    const t = (y - fadeStart) / (fadeEnd - fadeStart);
    return textOpacity * t * t * t * (t * (t * 6 - 15) + 10);
  }
  if (y < solidAt)
    return (
      textOpacity + ((1 - textOpacity) * (y - fadeEnd)) / (solidAt - fadeEnd)
    );
  return 1;
};

// Mean overlay over the rows [top, bottom) of the canvas.
const meanOverlay = (top, bottom, fade) => {
  const a = Math.max(top, 0);
  const b = Math.max(bottom, a + 1);
  const step = Math.max(1, Math.floor((b - a) / 40));
  let sum = 0;
  let n = 0;
  for (let y = a; y < b; y += step) {
    sum += overlayAt(y, fade);
    n += 1;
  }
  return n ? sum / n : 0;
};

// How a subject fares in one placement: the share of it hidden by the fade
// (mean overlay over its visible rows) and the share cut off by the canvas.
const subjectFate = (s, placement, frame, fade) => {
  const left = placement.x + s.x * placement.width;
  const top = placement.y + s.y * placement.height;
  const width = s.width * placement.width;
  const height = s.height * placement.height;
  const visW = Math.max(
    0,
    Math.min(left + width, frame.width) - Math.max(left, 0),
  );
  const visH = Math.max(
    0,
    Math.min(top + height, frame.height) - Math.max(top, 0),
  );
  const cropped = 1 - (visW * visH) / Math.max(1, width * height);
  const covered = visH
    ? meanOverlay(
        Math.max(top, 0),
        Math.min(top + height, frame.height),
        fade,
      ) *
      (1 - cropped)
    : 0;
  return { covered, cropped, top, bottom: top + height };
};

// Scores one placement: lower is better.
const scorePlacement = (subjects, placement, frame, fade, zoom) => {
  let score = 0;
  for (const s of subjects) {
    const fate = subjectFate(s, placement, frame, fade);
    score +=
      (WEIGHTS[s.kind] ?? 1) * fate.covered +
      (CROP_WEIGHTS[s.kind] ?? 1) * fate.cropped;
  }
  // Prefer the natural framing: little zoom, and no needless drop of the
  // picture's top (a face high in a portrait stays where it was framed).
  return score + (zoom - 1) * 1.5;
};

// Where the artwork goes. The picture is scaled to cover the width and to
// reach `coverTo` (below the text the plate is solid navy anyway), then the
// zoom (up to +20 %), the horizontal and vertical offsets and, when nothing
// else frees a face, a shorter fade are tried; the placement that hides and
// crops the fewest weighted subjects wins. Without subjects the frame's
// `focus` band (where the art prompt asks for the products) is used.
export const placeArtwork = ({
  artWidth,
  artHeight,
  frame,
  fade: baseFade,
  coverTo,
  subjects = [],
  fades = null,
}) => {
  const W = frame.width;
  const reach = Math.min(frame.height, Math.max(coverTo, baseFade.fadeEnd));
  const base = Math.max(W / artWidth, reach / artHeight);
  const list = subjects.length
    ? subjects
    : [
        {
          kind: "other",
          x: 0.15,
          y: frame.focus.top,
          width: 0.7,
          height: frame.focus.bottom - frame.focus.top,
        },
      ];
  const weightSum = list.reduce((sum, s) => sum + (WEIGHTS[s.kind] ?? 1), 0);
  const centreX =
    list.reduce(
      (sum, s) => sum + (s.x + s.width / 2) * (WEIGHTS[s.kind] ?? 1),
      0,
    ) / weightSum;
  const options = fades?.length ? fades : [{ fade: baseFade, penalty: 0 }];
  let best = null;
  for (const zoom of [1, 1.06, 1.12, 1.2]) {
    const scale = base * zoom;
    const width = Math.round(artWidth * scale);
    const height = Math.round(artHeight * scale);
    const x = Math.round(
      Math.min(0, Math.max(W - width, W / 2 - centreX * width)),
    );
    const minY = Math.min(0, reach - height);
    const step = Math.max(2, Math.round((0 - minY) / 60));
    const ys = [];
    for (let y = 0; y > minY; y -= step) ys.push(y);
    ys.push(minY);
    for (const { fade, penalty } of options)
      for (const y of ys) {
        const placement = { x, y, width, height, scale };
        const score =
          scorePlacement(list, placement, frame, fade, zoom) + penalty;
        if (!best || score < best.score - 1e-6)
          best = { placement, fade, score };
      }
  }
  const { placement, fade } = best;
  const fates = list.map((s) => ({
    kind: s.kind,
    ...subjectFate(s, placement, frame, fade),
  }));
  return {
    ...placement,
    fade,
    score: Math.round(best.score * 1000) / 1000,
    subjects: fates.map((f) => ({
      kind: f.kind,
      covered: Math.round(f.covered * 1000) / 1000,
      cropped: Math.round(f.cropped * 1000) / 1000,
    })),
    estimated: !subjects.length,
  };
};
