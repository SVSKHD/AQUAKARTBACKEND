import { estimateImageCost } from "../images/pricing.js";
import {
  addDays,
  localDate,
  monthEnd,
  monthStart,
  slotInstant,
  weekStart,
} from "../lib/time.js";
import { festivalSlot } from "../settings.js";
import { jobKey } from "../statuses.js";

export { monthEnd, monthStart, weekStart };

// Future occurrences of the content automation, worked out from the same
// settings the dispatcher plans from (src/content/dispatcher.js). Pure
// functions: nothing is written and nothing paid for. An occurrence whose
// job key already exists in content_jobs is left out, so a projection turns
// into the real job instead of appearing twice.
//
// Keys follow the dispatcher exactly:
//   blog slot           `${date}:${slot}`
//   Instagram post      `${date}:ig-${slot}`      (after the blog draft)
//   festival greeting   `${date}:${festivalSlot(name)}`

export const MAX_FORECAST_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

const usd = (value) => Math.round((Number(value) || 0) * 1_000_000) / 1_000_000;

// ---------------------------------------------------------------------------
// Festivals

// Dates of one festival between from and to (inclusive, YYYY-MM-DD).
// recurrence "fixed": the same month and day every year (Republic Day,
// Christmas); "once" (the default, and every older entry): only the stored
// date. Lunar festivals must stay "once" with a date entered per year, so a
// Gregorian rule is never applied to them.
export const festivalDates = (festival, from, to) => {
  if (!festival?.date) return [];
  if (festival.recurrence !== "fixed")
    return festival.date >= from && festival.date <= to ? [festival.date] : [];
  const monthDay = festival.date.slice(5);
  const dates = [];
  const firstYear = Math.max(
    Number(from.slice(0, 4)),
    Number(festival.date.slice(0, 4)),
  );
  for (let year = firstYear; year <= Number(to.slice(0, 4)); year += 1) {
    const date = `${year}-${monthDay}`;
    // 29 February only in leap years.
    const real =
      new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
    if (real && date >= from && date <= to && date >= festival.date)
      dates.push(date);
  }
  return dates;
};

export const festivalLeadDays = (festival, festivals) =>
  festival.leadDays ?? festivals.leadDays;
export const festivalPostAt = (festival, festivals) =>
  festival.postAt || festivals.postAt;

// The note Claude gets for a festival: staff instructions plus the style.
export const festivalNote = (festival) =>
  [festival.note, festival.style ? `Creative style: ${festival.style}` : null]
    .filter(Boolean)
    .join(". ")
    .slice(0, 400) || null;

// ---------------------------------------------------------------------------
// Cost estimates (USD, application estimates; never the provider balance)

const openaiOn = (settings, use) => {
  const gen = settings.imageGeneration;
  return Boolean(
    gen?.provider === "openai" &&
    gen.openai?.enabled &&
    gen.openai.useFor?.[use],
  );
};

const pictureUsd = (settings, size, references = 0) => {
  const gen = settings.imageGeneration;
  return estimateImageCost({
    model: gen.openai.model,
    quality: gen.openai.quality,
    size,
    promptChars: 1200,
    references: Array.from({ length: references }, () => ({})),
  }).usd;
};

const CLAUDE_LINE = Object.freeze({
  provider: "anthropic",
  item: "Claude writing",
  basis: "unavailable",
  reason: "Claude usage is not recorded per job, so its cost is unknown",
});
const RENDER_LINE = Object.freeze({
  provider: "ffmpeg",
  item: "Video rendering",
  basis: "unavailable",
  reason: "Rendered on Aquakart's server; no per-use charge is recorded",
});
const AUDIO_LINE = Object.freeze({
  provider: "aureon",
  item: "Background audio",
  basis: "unavailable",
  reason: "Licensed library track; no per-use charge is recorded",
});

const reelOn = (settings) => settings.social?.reels?.automatic === true;
const slidesOf = (settings) => {
  const slides = settings.social?.reels?.slides;
  return reelOn(settings) && slides?.enabled ? slides.count || 2 : 0;
};
const usesPhoto = (settings) =>
  ["photo", "gemini_photo"].includes(
    settings.instagram?.imageSource || "photo",
  );

// Picture lines for one kind of occurrence. expected: what one normal run
// pays; max: the most it may pay (rejected pictures tried again, own photos
// for value slides).
export const estimateFor = (settings, type) => {
  const lines = [CLAUDE_LINE];
  const gen = settings.imageGeneration || {};
  const model = gen.openai?.model || null;
  const tries = Math.max(1, settings.social?.creative?.maxImageTries || 1);
  const visualCheck = settings.social?.creative?.visualCheck !== false;
  const extraTries = visualCheck ? tries - 1 : 0;

  if (type === "blog") {
    if (openaiOn(settings, "blogBanners")) {
      const each = pictureUsd(settings, "1024x1024");
      lines.push({
        provider: "openai",
        model,
        item: "Blog banner picture",
        basis: "estimate",
        count: 1,
        usd: each,
        maxUsd: each,
      });
    } else if (
      settings.images?.mode === "illustration" &&
      gen.geminiImagesEnabled
    ) {
      lines.push({
        provider: "gemini",
        model: settings.images.geminiModel,
        item: "Blog illustration",
        basis: "unavailable",
        reason: "Gemini pictures are not priced by the application",
      });
    } else {
      lines.push({
        provider: "claude_svg",
        item: "Blog banner drawn as SVG",
        basis: "none",
        usd: 0,
        maxUsd: 0,
        reason: "No paid picture: Claude draws the banner",
      });
    }
  }

  if (type === "social" || type === "festival") {
    const use = type === "festival" ? "festivals" : "instagram";
    const size = reelOn(settings) ? "1024x1536" : "1024x1024";
    const refs =
      type === "social" && settings.social?.creative?.productReferences ? 1 : 0;
    if (type === "social" && !usesPhoto(settings)) {
      lines.push({
        provider: "reuse",
        item: "Blog picture reused",
        basis: "none",
        usd: 0,
        maxUsd: 0,
        reason: "Settings reuse the blog illustration",
      });
    } else if (openaiOn(settings, use)) {
      const each = pictureUsd(settings, size, refs);
      const slideExtras =
        type === "social" && settings.social?.reels?.slides?.extraPictures
          ? Math.max(0, slidesOf(settings) - 1)
          : 0;
      const slideEach = slideExtras ? pictureUsd(settings, "1024x1536") : 0;
      lines.push({
        provider: "openai",
        model,
        item: type === "festival" ? "Festival photo" : "Post photo",
        basis: "estimate",
        count: 1,
        usd: each,
        maxUsd: usd(each * (1 + extraTries) + slideEach * slideExtras),
        note:
          extraTries || slideExtras
            ? `Up to ${1 + extraTries + slideExtras} pictures when a picture is rejected${slideExtras ? " or a slide needs its own photo" : ""}`
            : null,
      });
    } else if (gen.provider === "gemini" && gen.geminiImagesEnabled) {
      lines.push({
        provider: "gemini",
        model: settings.instagram?.photoModel || null,
        item: "Photo",
        basis: "unavailable",
        reason: "Gemini pictures are not priced by the application",
      });
    } else {
      lines.push({
        provider: "openai",
        model,
        item: "Photo",
        basis: "blocked",
        usd: 0,
        maxUsd: 0,
        reason:
          type === "festival"
            ? "OpenAI pictures are off for festivals: the job waits as pending configuration"
            : "OpenAI pictures are off for Instagram: the blog picture is used",
      });
    }
    if (reelOn(settings)) lines.push(RENDER_LINE, AUDIO_LINE);
  }

  const known = lines.filter((line) => typeof line.usd === "number");
  return {
    currency: "USD",
    expectedUsd: usd(known.reduce((sum, line) => sum + line.usd, 0)),
    maxUsd: usd(
      known.reduce((sum, line) => sum + (line.maxUsd ?? line.usd), 0),
    ),
    // Parts whose cost is not known: never counted as zero.
    unavailable: lines
      .filter((line) => line.basis === "unavailable")
      .map((line) => line.provider),
    lines,
  };
};

// ---------------------------------------------------------------------------
// Occurrences

const social = (settings) => ({
  format: reelOn(settings) ? "reel" : "image",
  slides: slidesOf(settings),
  story: settings.social?.reels?.publishStory !== false && reelOn(settings),
  threads: settings.social?.threads?.crossPost === true,
});

const platformsOf = (settings) => {
  const s = social(settings);
  return [
    "instagram",
    ...(s.story ? ["instagram_story"] : []),
    ...(s.threads ? ["threads"] : []),
  ];
};

const imageProvider = (settings, use) =>
  openaiOn(settings, use)
    ? "openai"
    : settings.imageGeneration?.geminiImagesEnabled
      ? "gemini"
      : null;

// Every occurrence the automation would plan between from and to (local
// dates, inclusive), as the dispatcher would make it. `now`: occurrences
// whose deadline has passed are not projected. `existingKeys`: job keys that
// already exist (left out). Nothing here writes or pays.
export const projectOccurrences = (
  settings,
  { from, to, now = Date.now(), existingKeys = new Set() } = {},
) => {
  if (!from || !to || from > to) return [];
  const tz = settings.timezone || "Asia/Kolkata";
  const nowMs = new Date(now).getTime();
  const out = [];
  const keep = (item) => {
    if (existingKeys.has(item.key)) return;
    if (new Date(item.deadlineAt).getTime() <= nowMs) return;
    out.push(item);
  };

  const days = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    days.push(date);
    if (days.length > MAX_FORECAST_DAYS) break;
  }

  if (settings.enabled) {
    const s = social(settings);
    const blogCost = estimateFor(settings, "blog");
    const socialCost = estimateFor(settings, "social");
    for (const date of days) {
      for (const slot of settings.slots || []) {
        const prepareAt = slotInstant(date, slot.prepareAt, tz);
        const draftBy = slotInstant(date, slot.draftBy, tz);
        keep({
          key: jobKey(date, slot.name),
          date,
          slot: slot.name,
          channel: "blog",
          type: "blog",
          title: `Blog · ${slot.name}`,
          platforms: ["website"],
          generateAt: prepareAt.toISOString(),
          deadlineAt: draftBy.toISOString(),
          publishAt: null,
          provider: imageProvider(settings, "blogBanners"),
          cost: blogCost,
        });
        if (settings.instagram?.squareDrafts) {
          const suggested = settings.social?.publishTimes?.[slot.name];
          keep({
            key: jobKey(date, `ig-${slot.name}`),
            date,
            slot: `ig-${slot.name}`,
            channel: "instagram_square",
            type: s.format === "reel" ? "instagram_reel" : "instagram_post",
            title: `${s.format === "reel" ? "Reel" : "Instagram post"} · ${slot.name} blog`,
            platforms: platformsOf(settings),
            // Made once the blog draft is saved (by the blog deadline).
            generateAt: draftBy.toISOString(),
            deadlineAt: new Date(draftBy.getTime() + DAY_MS / 2).toISOString(),
            // Suggested only: a person approves and schedules every post.
            publishAt: suggested
              ? slotInstant(date, suggested, tz).toISOString()
              : null,
            publishBasis: "suggested",
            slides: s.slides,
            provider: imageProvider(settings, "instagram"),
            cost: socialCost,
          });
        }
      }
    }
  }

  const festivals = settings.festivals;
  if (settings.enabled && festivals?.enabled) {
    const festCost = estimateFor(settings, "festival");
    for (const festival of festivals.list || []) {
      if (!festival.enabled) continue;
      for (const date of festivalDates(festival, from, to)) {
        const lead = festivalLeadDays(festival, festivals);
        const postAt = slotInstant(
          date,
          festivalPostAt(festival, festivals),
          tz,
        );
        keep({
          key: jobKey(date, festivalSlot(festival.name)),
          date,
          slot: festivalSlot(festival.name),
          channel: "instagram_festival",
          type: "festival",
          title: `${festival.name} greeting`,
          festival: festival.name,
          category: festival.category || "custom",
          platforms: platformsOf(settings),
          // The dispatcher starts it on its first run of this day.
          generateAt: slotInstant(
            addDays(date, -lead),
            "00:00",
            tz,
          ).toISOString(),
          deadlineAt: postAt.toISOString(),
          publishAt: postAt.toISOString(),
          publishBasis: "suggested",
          provider: imageProvider(settings, "festivals"),
          cost: festCost,
        });
      }
    }
  }
  return out.sort((a, b) => a.generateAt.localeCompare(b.generateAt));
};

// ---------------------------------------------------------------------------
// Pipeline labels: one display stage per item, mapped from the statuses the
// records already have (no new states are stored).

export const PIPELINE = Object.freeze([
  "planned",
  "scheduled",
  "generating",
  "rendering",
  "validating",
  "awaiting_approval",
  "approved",
  "publishing",
  "published",
  "failed",
  "cancelled",
]);

export const jobStage = (job, now = Date.now()) => {
  const status = job.status;
  if (status === "planned")
    return job.startedAt || new Date(job.prepareAt).getTime() <= now
      ? "generating"
      : "scheduled";
  if (status === "text_ready" || status === "image_raw") return "generating";
  if (status === "image_branded" || status === "ready") return "validating";
  if (status === "drafted") return "awaiting_approval";
  if (status === "buffer") return "scheduled";
  if (status === "skipped") return "cancelled";
  if (status === "missed" || String(status).startsWith("failed:"))
    return "failed";
  return "planned";
};

export const postStage = (post) => {
  const schedule = post.publishSchedule?.state;
  if (post.status === "published") return "published";
  if (post.status === "publishing" || schedule === "publishing")
    return "publishing";
  if (post.status === "rejected") return "cancelled";
  if (schedule === "failed") return "failed";
  const render = post.reel?.render?.status;
  if (post.format === "reel" && ["queued", "rendering"].includes(render))
    return "rendering";
  if (post.status === "approved") return "approved";
  return "awaiting_approval";
};

export const blogStage = (blog) =>
  blog.status === "published" ? "published" : "awaiting_approval";

// Local date range helpers.
export const todayIn = (settings, now = Date.now()) =>
  localDate(now, settings.timezone || "Asia/Kolkata");

export const daysBetween = (from, to) =>
  Math.round(
    (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / DAY_MS,
  ) + 1;
