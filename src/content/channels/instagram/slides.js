import { createHash } from "node:crypto";
import sharp from "sharp";
import { buildArtPrompt } from "../../creative/artPrompt.js";
import { layoutOf } from "../../creative/cinematic.js";
import {
  DEFAULT_CTA,
  SLIDE_FRAME,
  cinematicSetProblems,
  composeSlides,
  normalizeSlides,
  safeCta,
  slideCheckRows,
} from "../../creative/slides.js";
import { checkArtwork, reviewSlides } from "../../creative/visualCheck.js";

// Multi-slide educational Reels in the blog → Instagram pipeline.
//
//   write: Claude adds the words of every slide (slideTextSchema)
//   image: slide 1 uses the checked GPT photo; each value slide gets, in
//          order of cost: a close-up cut from that photo (free), its own
//          GPT photo (one paid picture, checked, only when extraPictures is
//          on and the budget allows), or a different crop of slide 1's
//          photo (free)
//   brand: the finished slides with their checks and Claude's review
//   draft: the Reel is saved in slide mode (the app renders it)
//
// Nothing here can lose the post, and nothing silently turns it into a
// single-picture Reel: when slides can't be made or don't pass, the brand
// stage retries what may pass another time (Claude's review; no new paid
// picture), then the draft is flagged "needs review" with the reason and no
// Reel is prepared, so staff decide in the CRM.

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const SLIDE_DEFAULTS = Object.freeze({
  enabled: true,
  count: 2,
  slideSec: null,
  transition: "mask_reveal",
  transitionSec: 0.8,
  extraPictures: true,
});

// The slide settings for automatic Reels, or null when slides are off.
export const slideSettings = (settings) => {
  const value = {
    ...SLIDE_DEFAULTS,
    ...(settings?.social?.reels?.slides || {}),
  };
  if (!value.enabled || settings?.social?.reels?.automatic !== true)
    return null;
  const count = Math.min(3, Math.max(2, Number(value.count) || 2));
  return {
    ...value,
    count,
    // 2 slides: 7 + 7 - 0.8 = 13.2 s; 3 slides: 3 x 5.5 - 1.6 = 14.9 s.
    slideSec: Number(value.slideSec) || (count === 2 ? 7 : 5.5),
  };
};

const clean = (v) =>
  String(v ?? "")
    .replace(/\s+/g, " ")
    .trim();

// Claude's slide words, made safe: CTAs that promise anything are replaced
// and the last slide always ends with a quiet CTA.
export const slideTextFromClaude = (data, count) => {
  const value = (data?.value || []).slice(0, count - 1);
  if (!data?.hook || value.length < count - 1) return null;
  const slides = [
    {
      role: "hook",
      eyebrow: clean(data.hook.eyebrow),
      headline: clean(data.hook.headline),
      answer: clean(data.hook.answer),
    },
    ...value.map((v, i) => ({
      role: "value",
      eyebrow: clean(v.eyebrow),
      headline: clean(v.headline),
      points: (v.points || []).map(clean).filter(Boolean).slice(0, 3),
      cta: safeCta(v.cta) || (i === value.length - 1 ? DEFAULT_CTA : null),
      visual: {
        source: v.visual?.source === "photo" ? "photo" : "detail",
        subject: clean(v.visual?.subject).slice(0, 120),
        scene: v.visual?.scene ? clean(v.visual.scene).slice(0, 700) : null,
        why: clean(v.visual?.why).slice(0, 160),
      },
    })),
  ];
  return slides;
};

// A portrait 2:3 cut of the art around `box` (fractions), at least `min`
// of the art's width, the box a little above the middle, as 1024x1536.
export const portraitCrop = async (art, box, { min = 0.45 } = {}) => {
  const meta = await sharp(art).metadata();
  const W = meta.width;
  const H = meta.height;
  let w = Math.max(box.width * W * 1.25, min * W);
  let h = w * 1.5;
  if (h < box.height * H * 1.2) {
    h = box.height * H * 1.2;
    w = h / 1.5;
  }
  if (w > W) {
    w = W;
    h = w * 1.5;
  }
  if (h > H) {
    h = H;
    w = h / 1.5;
  }
  const cx = (box.x + box.width / 2) * W;
  const cy = (box.y + box.height / 2) * H;
  const left = Math.round(Math.min(Math.max(0, cx - w / 2), W - w));
  const top = Math.round(Math.min(Math.max(0, cy - h * 0.4), H - h));
  return sharp(art)
    .extract({ left, top, width: Math.round(w), height: Math.round(h) })
    .resize(1024, 1536, { fit: "cover" })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toBuffer();
};

const validBox = (b) =>
  b &&
  [b.x, b.y, b.width, b.height].every((v) => Number.isFinite(v)) &&
  b.width > 0.05 &&
  b.height > 0.05;

const storeArt = async (deps, buffer, folder = "slide-art") => {
  const hash = sha256(buffer);
  const stored = await deps.uploader.uploadImage(buffer, {
    publicId: `aquakart/content/${folder}/${hash.slice(0, 32)}`,
  });
  const meta = await sharp(buffer).metadata();
  return {
    url: stored.secure_url,
    publicId: stored.public_id,
    sha256: hash,
    width: meta.width,
    height: meta.height,
  };
};

// The pictures of every slide. `makePhoto` is the stage's photoOutput
// (ledger key, budget and daily limit); `hero` is slide 1's checked image
// output. Returns [{ source, url, sha256, ... }] in slide order.
export const slideArtOutputs = async ({
  job,
  outputs,
  hero,
  settings,
  signal,
  deps,
  makePhoto,
  topic,
  log = console,
}) => {
  const options = slideSettings(settings);
  const cinematic = layoutOf(settings) === "cinematic";
  const slides = outputs.write.slides;
  const { direction } = outputs.write;
  const heroBuffer = await deps.download(hero.url);
  const arts = [
    {
      source: "photo",
      url: hero.url,
      publicId: hero.publicId || null,
      sha256: sha256(heroBuffer),
      width: 1024,
      height: 1536,
      subject: direction.subjects?.[0]?.name || null,
      // The boxes let the CRM cut a close-up or wider crop later.
      check: hero.check
        ? {
            passed: hero.check.passed ?? null,
            score: hero.check.score ?? null,
            productBox: validBox(hero.productBox) ? hero.productBox : null,
            detailBox: validBox(hero.detailBox) ? hero.detailBox : null,
            subjects: hero.subjects || [],
          }
        : null,
    },
  ];
  const notes = [];
  for (const [index, slide] of slides.entries()) {
    if (index === 0) continue;
    const n = index + 1;
    const visual = slide.visual || {};
    const detailBox = validBox(hero.detailBox) ? hero.detailBox : null;
    let art = null;
    const closeUp = async () => ({
      ...(await storeArt(deps, await portraitCrop(heroBuffer, detailBox))),
      source: "detail",
      subject: visual.subject || direction.detail?.subject || null,
    });
    // 1. A close-up of slide 1's photo (free) when Claude asked for it and
    //    the check located the detail. Cinematic Reels want a distinct
    //    photo for slide 2 first; the close-up is their fallback.
    if (!cinematic && visual.source === "detail" && detailBox)
      art = await closeUp();
    // 2. Its own photo, when allowed: one paid picture, checked once.
    if (!art && options?.extraPictures && visual.scene) {
      const slideDirection = {
        ...direction,
        scene: visual.scene,
        detail: null,
        message: visual.why || direction.message,
      };
      try {
        const photo = await makePhoto({
          job,
          scene: visual.scene,
          use: "instagram",
          settings,
          signal,
          deps,
          recent: [],
          keyTag: `slide${n}-image`,
          promptFor: (variation) =>
            buildArtPrompt({
              direction: slideDirection,
              frame: SLIDE_FRAME,
              variation,
            }),
        });
        const buffer = await deps.download(photo.url);
        const check = await checkArtwork({
          claudeJson: deps.claudeJson,
          buffer,
          topic,
          headline: slide.headline,
          direction: slideDirection,
          signal,
        });
        if (check.passed)
          art = {
            source: "photo",
            url: photo.url,
            publicId: null,
            sha256: sha256(buffer),
            width: 1024,
            height: 1536,
            subject: visual.subject || null,
            imageRequestId: photo.generationKey || null,
            costUsd: photo.costUsd ?? null,
            check: { passed: true, score: check.score },
          };
        else
          notes.push(
            `Slide ${n}: its own photo was rejected (${check.failures.join(", ")}); a crop of slide 1's photo is used`,
          );
      } catch (error) {
        if (signal?.aborted) throw error;
        log.warn?.("content-automation: slide photo skipped:", error?.message);
        notes.push(
          `Slide ${n}: no own photo (${String(error?.message || error).slice(0, 120)}); a crop of slide 1's photo is used`,
        );
      }
    }
    if (!art && cinematic && detailBox) art = await closeUp();
    // 3. A different crop of slide 1's photo (free). Cinematic Reels flag
    //    this for review (cinematicSetProblems): it repeats slide 1.
    if (!art) {
      const box = validBox(hero.productBox)
        ? hero.productBox
        : { x: 0.2, y: 0.1, width: 0.6, height: 0.5 };
      art = {
        ...(await storeArt(
          deps,
          await portraitCrop(heroBuffer, box, { min: 0.62 }),
        )),
        source: "reuse",
        subject: direction.subjects?.[0]?.name || null,
      };
    }
    arts.push(art);
  }
  return { arts, notes };
};

// Slides as the Reel stores them (normalizeSlides input).
export const reelSlidesFrom = ({ write, image, settings }) => {
  const options = slideSettings(settings) || SLIDE_DEFAULTS;
  const motionOf = (direction) =>
    direction?.motion === "slow_zoom_out"
      ? "zoom_out"
      : direction?.motion === "still"
        ? "still"
        : "zoom_in";
  return {
    slides: write.slides.map((slide, i) => ({
      id: `s${i + 1}`,
      role: slide.role,
      eyebrow: slide.eyebrow,
      headline: slide.headline,
      answer: slide.answer || null,
      points: slide.points || [],
      cta: slide.cta || null,
      durationSec: options.slideSec || 7,
      motion: i === 0 ? motionOf(write.direction) : "parallax",
      art: image.slides[i],
    })),
    transition: {
      type: options.transition || "crossfade",
      durationSec: options.transitionSec ?? 0.8,
    },
    layout: layoutOf(settings),
  };
};

// Finished slides, their checks and Claude's review. Returns
// { kept, set, items, rows, review, reason }; kept false means the post
// stays a single-picture Reel (reason says why).
export const slideBrandOutput = async ({
  outputs,
  settings,
  deps,
  topic,
  signal,
}) => {
  const { logo: logoSettings } = settings.images;
  let set;
  try {
    set = normalizeSlides(
      reelSlidesFrom({
        write: outputs.write,
        image: outputs.image,
        settings,
      }),
    );
  } catch (error) {
    return { kept: false, reason: `Slides invalid: ${error.message}` };
  }
  if (set.layout === "cinematic") {
    const problems = cinematicSetProblems(set.slides);
    if (problems.length) return { kept: false, reason: problems.join("; ") };
  }
  const [logo, ...arts] = await Promise.all([
    deps.loadLogo(logoSettings.whiteUrl),
    ...set.slides.map((s) => deps.download(s.art.url)),
  ]);
  let composed;
  try {
    composed = await composeSlides({
      slides: set.slides,
      arts,
      logo,
      widthPercent: logoSettings.widthPercent,
      clearSpaceRatio: logoSettings.clearSpaceRatio,
      layout: set.layout,
    });
  } catch (error) {
    return { kept: false, reason: error.message };
  }
  const rows = slideCheckRows(composed);
  const failed = rows.filter((r) => !r.ok);
  if (failed.length)
    return {
      kept: false,
      reason: failed.map((r) => r.detail).join("; "),
      rows,
    };
  const items = [];
  for (const [i, c] of composed.entries()) {
    const hash = sha256(c.finished.buffer);
    const stored = await deps.uploader.uploadImage(c.finished.buffer, {
      publicId: `aquakart/content/slides/${hash.slice(0, 32)}`,
    });
    items.push({
      id: set.slides[i].id,
      url: stored.secure_url,
      sha256: hash,
      checks: c.finished.checks,
    });
  }
  let review;
  try {
    review = await reviewSlides({
      claudeJson: deps.claudeJson,
      composites: composed.map((c) => c.finished.buffer),
      slides: set.slides,
      topic,
      blog: {
        summary: outputs.plan.summary || outputs.plan.shortDescription,
        highlights: outputs.plan.highlights || [],
      },
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      kept: false,
      retry: true,
      reason: `The slide review couldn't run: ${String(error?.message || error).slice(0, 160)}`,
      items,
      rows,
    };
  }
  const reviewSummary = {
    passed: review.passed,
    failures: review.failures,
    summary: review.summary,
    model: review.model,
  };
  if (!review.passed)
    return {
      kept: false,
      retry: true,
      reason: `Slide review: ${review.failures.join("; ")}`,
      items,
      rows,
      review: reviewSummary,
    };
  return { kept: true, set, items, rows, review: reviewSummary };
};
