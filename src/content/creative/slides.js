import { BlogToolError } from "../../services/mcp/errors.js";
import {
  cinematicCheckRows,
  composeCinematicLayers,
  finishCinematic,
} from "./cinematic.js";
import { composeEditorialLayers, finishEditorial } from "./editorial.js";
import { EDITORIAL_FRAMES } from "./system.js";

// Multi-slide educational Reels (creative system v2, slides v1).
//
//   slide 1 "hook":  eyebrow, headline, and the answer right under it
//   slide 2 "value": eyebrow, headline, 2-3 practical points, a quiet CTA
//   (optional slide 3: another "value" slide)
//
// Each slide is the editorial layout on a 9:16 frame with a taller content
// band. Claude writes the words, GPT Image (or a reused crop / picture)
// gives the photo; the words and the real logo are drawn here, never by an
// AI. The layers stay apart (plate, text, logo) so FFmpeg animates them:
// the photo zooms or drifts, the text fades in, the logo never moves.

export const SLIDES_VERSION = 1;

// Reel frame with a content band tall enough for points; same safe area
// as Reels and Stories (Instagram's overlays).
export const SLIDE_FRAME = Object.freeze({
  ...EDITORIAL_FRAMES.reel,
  id: "slide",
  label: "Reel slide 9:16",
  band: 520,
  headline: { start: 72, min: 44 },
  sublineMaxHeight: 156,
});

export const SLIDE_ROLES = ["hook", "value"];
export const SLIDE_MOTIONS = ["still", "zoom_in", "zoom_out", "parallax"];
// Restrained transitions, all made by FFmpeg (xfade) or a plain cut.
export const TRANSITIONS = Object.freeze({
  crossfade: { label: "Crossfade", xfade: "fade" },
  fade_navy: { label: "Fade through dark", xfade: "fadeblack" },
  slide: { label: "Gentle slide", xfade: "smoothleft" },
  // Cinematic (composition v4): mask transitions. Pixels that are the same
  // on both slides (the watermark) don't move.
  mask_reveal: { label: "Rounded reveal", xfade: "circleopen" },
  wipe_up: { label: "Soft wipe up", xfade: "smoothup" },
  cut: { label: "Cut", xfade: null },
});
// "cinematic": composition v4 (rounded photo card, info row with the
// domain and logo, 10 % watermark, text at most 15 %); "editorial": the
// older navy band. Sets saved before v4 have no layout and stay editorial.
export const SLIDE_LAYOUTS = ["cinematic", "editorial"];
export const TRANSITION_TYPES = Object.keys(TRANSITIONS);
export const ART_SOURCES = ["photo", "detail", "reuse"];

export const SLIDE_LIMITS = Object.freeze({
  minSlides: 2,
  maxSlides: 3,
  eyebrow: 32,
  headline: 72,
  answer: 170,
  point: 90,
  minPoints: 2,
  maxPoints: 3,
  cta: 48,
  minDuration: 3,
  maxDuration: 10,
  minTransition: 0.3,
  maxTransition: 1.2,
});
export const DEFAULT_SLIDE_DURATION = 7;
export const DEFAULT_TRANSITION = Object.freeze({
  type: "crossfade",
  durationSec: 0.8,
});
// A CTA Claude writes may not promise prices, offers or guarantees; it is
// replaced with this one.
export const DEFAULT_CTA = "More on aquakart.co.in";
const RISKY_CTA =
  /\d|%|₹|\brs\.?\b|\bfree\b|offer|discount|\bsale\b|guarantee|warranty|cheap|lowest|best price/i;

export const safeCta = (text) => {
  const value = String(text || "").trim();
  if (!value) return null;
  return RISKY_CTA.test(value) || value.length > SLIDE_LIMITS.cta
    ? DEFAULT_CTA
    : value;
};

const invalid = (field, message) =>
  new BlogToolError("VALIDATION_FAILED", message, { field });

const clean = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const textField = (value, field, max, { required = false } = {}) => {
  const text = clean(value);
  if (!text && required) throw invalid(field, `${field} is required`);
  if (text.length > max)
    throw invalid(field, `${field} must be at most ${max} characters`);
  return text || null;
};

const round2 = (value) => Math.round(value * 100) / 100;
const between = (value, field, min, max, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max)
    throw invalid(field, `${field} must be between ${min} and ${max}`);
  return round2(n);
};

// Stored art of a slide: a picture already on Cloudinary.
const normalizeArt = (art, field) => {
  if (!art?.url || !art?.sha256)
    throw invalid(field, "Every slide needs a picture");
  if (!/^https:\/\//.test(String(art.url)))
    throw invalid(field, "The slide picture must be an https link");
  return {
    url: String(art.url),
    publicId: art.publicId ? String(art.publicId) : null,
    sha256: String(art.sha256),
    width: Number(art.width) || null,
    height: Number(art.height) || null,
    source: ART_SOURCES.includes(art.source) ? art.source : "reuse",
    subject: art.subject ? clean(art.subject).slice(0, 160) : null,
    imageRequestId: art.imageRequestId ? String(art.imageRequestId) : null,
    check: art.check ?? null,
  };
};

// Validates a slide set (from Claude via the pipeline, or edited in the
// CRM). Returns { slides, transition }. The first slide is the hook (its
// answer is required: never a question alone); the others are value
// slides with 2-3 points.
export const normalizeSlides = ({ slides, transition, layout } = {}) => {
  if (!Array.isArray(slides)) throw invalid("slides", "slides must be a list");
  if (
    slides.length < SLIDE_LIMITS.minSlides ||
    slides.length > SLIDE_LIMITS.maxSlides
  )
    throw invalid(
      "slides",
      `A slide Reel has ${SLIDE_LIMITS.minSlides}-${SLIDE_LIMITS.maxSlides} slides`,
    );
  const ids = new Set();
  const out = slides.map((slide, index) => {
    const at = `slides.${index}`;
    const role = index === 0 ? "hook" : "value";
    const id = clean(slide?.id) || `s${index + 1}`;
    if (!/^[a-z0-9_-]{1,24}$/i.test(id) || ids.has(id))
      throw invalid(`${at}.id`, "Each slide needs its own id");
    ids.add(id);
    const base = {
      id,
      role,
      eyebrow: textField(slide.eyebrow, `${at}.eyebrow`, SLIDE_LIMITS.eyebrow),
      headline: textField(
        slide.headline,
        `${at}.headline`,
        SLIDE_LIMITS.headline,
        { required: true },
      ),
      durationSec: between(
        slide.durationSec,
        `${at}.durationSec`,
        SLIDE_LIMITS.minDuration,
        SLIDE_LIMITS.maxDuration,
        DEFAULT_SLIDE_DURATION,
      ),
      motion: SLIDE_MOTIONS.includes(slide.motion)
        ? slide.motion
        : slide.motion === undefined || slide.motion === null
          ? index === 0
            ? "zoom_in"
            : "parallax"
          : (() => {
              throw invalid(
                `${at}.motion`,
                `motion must be one of ${SLIDE_MOTIONS.join(", ")}`,
              );
            })(),
      art: normalizeArt(slide.art, `${at}.art`),
    };
    if (role === "hook") {
      const answer = textField(
        slide.answer,
        `${at}.answer`,
        SLIDE_LIMITS.answer,
        { required: true },
      );
      return { ...base, answer, points: [], cta: null };
    }
    const points = (Array.isArray(slide.points) ? slide.points : [])
      .map((p, i) => textField(p, `${at}.points.${i}`, SLIDE_LIMITS.point))
      .filter(Boolean);
    if (
      points.length < SLIDE_LIMITS.minPoints ||
      points.length > SLIDE_LIMITS.maxPoints
    )
      throw invalid(
        `${at}.points`,
        `A value slide has ${SLIDE_LIMITS.minPoints}-${SLIDE_LIMITS.maxPoints} points`,
      );
    return {
      ...base,
      answer: null,
      points,
      cta: textField(slide.cta, `${at}.cta`, SLIDE_LIMITS.cta),
    };
  });
  const type = transition?.type ?? DEFAULT_TRANSITION.type;
  if (!TRANSITION_TYPES.includes(type))
    throw invalid(
      "transition.type",
      `transition must be one of ${TRANSITION_TYPES.join(", ")}`,
    );
  const durationSec =
    type === "cut"
      ? 0
      : between(
          transition?.durationSec,
          "transition.durationSec",
          SLIDE_LIMITS.minTransition,
          SLIDE_LIMITS.maxTransition,
          DEFAULT_TRANSITION.durationSec,
        );
  for (const slide of out)
    if (slide.durationSec <= durationSec * 1.5)
      throw invalid(
        `slides.${out.indexOf(slide)}.durationSec`,
        "A slide must last well over the transition",
      );
  return {
    slides: out,
    transition: { type, durationSec },
    layout: SLIDE_LAYOUTS.includes(layout) ? layout : "editorial",
  };
};

// Length of the Reel: slides overlap by the transition.
export const totalDuration = (slides, transition) =>
  round2(
    slides.reduce((sum, s) => sum + s.durationSec, 0) -
      Math.max(0, slides.length - 1) * (transition?.durationSec || 0),
  );

// What the editorial renderer draws for a slide.
export const slideContent = (slide) => ({
  eyebrow: slide.eyebrow,
  headline: slide.headline,
  subline: slide.role === "hook" ? slide.answer : null,
  points: slide.role === "value" ? slide.points : [],
  cta: slide.role === "value" ? slide.cta : null,
});

// Everything that shapes the rendered slides, for the Reel's config hash.
export const slidesDigest = ({ slides, transition, layout }) => ({
  v: SLIDES_VERSION,
  // Only cinematic sets carry it, so older Reels keep their config hash.
  ...(layout === "cinematic" ? { layout } : {}),
  transition,
  slides: slides.map((s) => ({
    role: s.role,
    eyebrow: s.eyebrow,
    headline: s.headline,
    answer: s.answer,
    points: s.points,
    cta: s.cta,
    durationSec: s.durationSec,
    motion: s.motion,
    art: s.art.sha256,
  })),
});

// What the cinematic renderer draws for each slide: slide 1 is the hook
// picture with its headline in the info row; slide 2 answers the hook (its
// answer as the lead line) with 2-3 takeaways; a third slide carries its
// takeaways only. The CTA is replaced by the domain in the info row.
export const cinematicContent = (slides, index) => {
  const slide = slides[index];
  if (slide.role === "hook")
    return { eyebrow: slide.eyebrow, headline: slide.headline };
  return {
    headline: slide.headline,
    lead: index === 1 ? slides[0].answer : null,
    points: slide.points,
  };
};

// Layers and the finished picture of every slide. The first slide fixes
// the logo's place; every other slide reuses it, so the logo stays still
// through the transitions. `arts` are the slides' picture buffers.
export const composeSlides = async ({
  slides,
  arts,
  logo,
  widthPercent,
  clearSpaceRatio,
  finish = true,
  layout = "editorial",
}) => {
  if (layout === "cinematic") {
    const out = [];
    for (const [index, slide] of slides.entries()) {
      let layers;
      try {
        layers = await composeCinematicLayers({
          art: arts[index],
          logo,
          content: cinematicContent(slides, index),
          widthPercent,
          frame: "reel",
          detailBox: null,
          subjects: slide.art?.check?.subjects?.length
            ? slide.art.check.subjects
            : null,
        });
      } catch (error) {
        if (error?.code === "TEXT_OVERFLOW")
          throw new BlogToolError(
            "SLIDE_TEXT_TOO_LONG",
            `The text of slide ${index + 1} doesn't fit; shorten the headline${slide.role === "hook" ? "" : index === 1 ? ", slide 1's answer or the points" : " or the points"}`,
            { field: `slides.${index}`, slide: index + 1 },
          );
        throw error;
      }
      out.push({
        id: slide.id,
        layers,
        finished: finish ? await finishCinematic(layers) : null,
      });
    }
    return out;
  }
  const out = [];
  let logoTop = null;
  for (const [index, slide] of slides.entries()) {
    let layers;
    try {
      layers = await composeEditorialLayers({
        art: arts[index],
        logo,
        content: slideContent(slide),
        widthPercent,
        clearSpaceRatio,
        frame: SLIDE_FRAME,
        anchor: "top",
        logoTop,
        // The picture check's boxes (photos only; crops have none, and the
        // renderer then estimates the busy part of the picture).
        subjects: slide.art?.check?.subjects?.length
          ? slide.art.check.subjects
          : null,
      });
    } catch (error) {
      if (error?.code === "TEXT_OVERFLOW")
        throw new BlogToolError(
          "SLIDE_TEXT_TOO_LONG",
          `The text of slide ${index + 1} doesn't fit; shorten the headline${slide.role === "hook" ? " or the answer" : ", the points or the CTA"}`,
          { field: `slides.${index}`, slide: index + 1 },
        );
      throw error;
    }
    logoTop ??= layers.logo.box.y;
    out.push({
      id: slide.id,
      layers,
      finished: finish ? await finishEditorial(layers) : null,
    });
  }
  return out;
};

// Validate-stage rows for the slides' own checks.
export const slideCheckRows = (composed) =>
  composed.flatMap(({ finished }, index) => {
    if (!finished) return [];
    const n = index + 1;
    const low = finished.checks.contrast.items.filter((c) => c.ratio < c.min);
    return [
      {
        id: `slide_${n}_logo_integrity`,
        ok: finished.checks.logo.ok,
        detail: `Slide ${n}: logo pixels differ by ${finished.checks.logo.meanDiff}, proportions by ${(finished.checks.logo.aspectDrift * 100).toFixed(2)}%`,
      },
      {
        id: `slide_${n}_text_contrast`,
        ok: finished.checks.contrast.ok,
        detail: low.length
          ? `Slide ${n}: low contrast (${low.map((c) => `${c.id} ${c.ratio}:1`).join(", ")})`
          : `Slide ${n}: all text at least 4.5:1`,
      },
      {
        id: `slide_${n}_safe_margins`,
        ok: finished.checks.safeMargins.ok,
        detail: `Slide ${n}: text and logo inside the Reel safe area`,
      },
      ...cinematicCheckRows(finished, `Slide ${n}`).map((row) => ({
        ...row,
        id: row.id.replace(/^Slide (\d+)_/, "slide_$1_"),
      })),
    ];
  });

// Cinematic sets: slide 2 must not show the same picture as slide 1 (a
// distinct photo or a component close-up), and the set must have 2+
// slides. Returns problems (empty when fine).
export const cinematicSetProblems = (slides) => {
  const problems = [];
  if (slides.length < 2)
    problems.push("a cinematic Reel needs 2 or more slides");
  const first = slides[0]?.art?.sha256;
  slides.slice(1).forEach((s, i) => {
    if (s.art?.sha256 === first)
      problems.push(`slide ${i + 2} repeats slide 1's picture`);
    if (s.art?.source === "reuse")
      problems.push(
        `slide ${i + 2} is only a wider crop of slide 1's photo (needs its own photo or a component close-up)`,
      );
  });
  return problems;
};
