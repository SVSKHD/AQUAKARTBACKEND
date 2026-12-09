// Job statuses for content automation. A slot job moves forward one step at a
// time; each step saves its stage outputs and moves the status together.
//
//   planned -> text_ready -> image_raw -> image_branded -> ready -> drafted
//
// "drafted" is the last step: the pipeline creates an unpublished draft and
// never publishes it. Other end states: failed:<stage> (attempts used up),
// missed (draftBy passed first), buffer (finished spare content kept for
// a later slot) and skipped (staff skipped the slot in the CRM).

export const STAGES = Object.freeze([
  "plan",
  "write",
  "image",
  "brand",
  "validate",
  "draft",
]);

export const STEPS = Object.freeze([
  Object.freeze({
    from: "planned",
    to: "text_ready",
    stages: ["plan", "write"],
  }),
  Object.freeze({ from: "text_ready", to: "image_raw", stages: ["image"] }),
  Object.freeze({ from: "image_raw", to: "image_branded", stages: ["brand"] }),
  Object.freeze({ from: "image_branded", to: "ready", stages: ["validate"] }),
  Object.freeze({ from: "ready", to: "drafted", stages: ["draft"] }),
]);

// Statuses a worker may pick up and move forward.
export const RUNNABLE = Object.freeze(STEPS.map((step) => step.from));
export const FAILED = Object.freeze(STAGES.map((stage) => `failed:${stage}`));
export const STATUSES = Object.freeze([
  ...RUNNABLE,
  "drafted",
  "buffer",
  "missed",
  "skipped",
  ...FAILED,
]);
export const TERMINAL = Object.freeze(
  STATUSES.filter((status) => !RUNNABLE.includes(status)),
);

// blog_banner: a Claude banner for an existing image-less blog.
// instagram_square: the slot's banner as a 1000x1000 Instagram draft
// (kind "social"), waiting for staff approval in the CRM.
export const CHANNELS = Object.freeze([
  "blog",
  "blog_banner",
  "instagram_square",
  "instagram_festival",
  // On-demand from the CRM Image studio (kind "studio"): Claude concept ->
  // GPT Image photo -> real logo -> Instagram draft for approval.
  "instagram_studio",
]);
export const JOB_KINDS = Object.freeze([
  "slot",
  "buffer",
  "banner",
  "social",
  "studio",
]);

// 3 attempts per step, waiting 60 s, then 120 s, between them.
export const MAX_ATTEMPTS = 3;
export const RETRY_BASE_MS = 60 * 1000;
export const retryDelayMs = (attempt) => RETRY_BASE_MS * 2 ** (attempt - 1);

export const jobKey = (date, slot) => `${date}:${slot}`;
