import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  squareBrandStage,
  squareCheckStage,
  squareDraftStage,
  squareImageStage,
  squarePlanStage,
  squareWriteStage,
} from "../src/content/channels/instagram/stages.js";
import {
  portraitCrop,
  slideSettings,
  slideTextFromClaude,
} from "../src/content/channels/instagram/slides.js";
import {
  DEFAULT_CTA,
  normalizeSlides,
  safeCta,
  totalDuration,
} from "../src/content/creative/slides.js";
import { slideReviewSchema } from "../src/content/creative/visualCheck.js";
import { DEFAULT_SETTINGS, validateSettings } from "../src/content/settings.js";
import {
  buildSlideshowArgs,
  slideTimeline,
} from "../src/social/reels/ffmpeg.js";
import {
  normalizeReelConfig,
  reelConfigHash,
} from "../src/social/reels/settings.js";

// Multi-slide educational Reels. No paid calls: Claude, GPT Image,
// Cloudinary and the social tools are fakes; sharp rendering is real.

const clone = (value) => JSON.parse(JSON.stringify(value));

const fakeArt = (width, height, seed = 0) =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="${width}" height="${height}" fill="#1d2c3a"/>
  <rect x="${width * (0.32 + seed * 0.01)}" y="${height * 0.14}" width="${width * 0.2}" height="${height * 0.44}" rx="${width * 0.09}" fill="#1f5fb8"/>
  <rect x="${width * 0.58}" y="${height * 0.36}" width="${width * 0.16}" height="${height * 0.22}" rx="8" fill="#e8eef2"/>
</svg>`),
  )
    .png()
    .toBuffer();

const fakeLogo = () =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180">
  <rect x="0" y="20" width="140" height="140" rx="70" fill="#ffffff"/>
  <rect x="170" y="60" width="440" height="60" rx="8" fill="#ffffff" fill-opacity="0.9"/>
</svg>`),
  )
    .png()
    .toBuffer();

const DIRECTION = {
  message: "An automatic softener uses very little electricity",
  composition: "technical_spotlight",
  compositionReason: "The valve head is where the electricity goes",
  subjects: [
    {
      name: "automatic water softener",
      look: "a tall blue FRP resin vessel with a round electronic control valve head on top",
      catalogueId: "64b000000000000000000001",
      role: "hero",
    },
  ],
  humanPresence: { needed: false, reason: "A product detail needs no person" },
  people: null,
  scene:
    "A softener in a clean tiled utility room, camera low at three-quarter angle, the valve head catching a soft side light",
  lighting: "soft directional daylight from the left",
  background: "dark slate tiles",
  detail: { subject: "the control valve head", why: "the only powered part" },
  motion: "slow_zoom_in",
};

const PASS = {
  relevant: true,
  productPresent: true,
  productAccuracy: "accurate",
  productProminence: "strong",
  peopleVisible: false,
  peopleObscureProduct: false,
  textOrLogoVisible: false,
  defects: false,
  brandFit: true,
  score: 8,
  problems: [],
  productBox: { x: 0.3, y: 0.1, width: 0.46, height: 0.5 },
  detailBox: { x: 0.33, y: 0.1, width: 0.2, height: 0.14 },
  summary: "A blue softener with its valve head",
};

const slideWords = (visual) => ({
  hook: {
    eyebrow: "Power bill",
    headline: "Does a water softener raise your power bill?",
    answer:
      "Barely. An automatic softener draws power mainly during its short regeneration cycle, a few units a month.",
  },
  value: [
    {
      eyebrow: "Good to know",
      headline: "Keep running costs low",
      points: [
        "Set regeneration for night hours when water use is low",
        "Top up salt before the brine tank runs empty",
        "Service the valve once a year",
      ],
      cta: "Get 20% off today",
      visual,
    },
  ],
});

const DETAIL_VISUAL = {
  source: "detail",
  subject: "the control valve head",
  scene: null,
  why: "the valve is the powered part the points talk about",
};
const PHOTO_VISUAL = {
  source: "photo",
  subject: "brine tank with salt",
  scene:
    "Close view of a white brine tank with its lid open showing clean softener salt, the blue vessel softly out of focus behind it",
  why: "salt top-up is the main upkeep",
};

const REVIEW_PASS = {
  slides: [
    { relevant: true, readable: true, accurate: true, problems: [] },
    { relevant: true, readable: true, accurate: true, problems: [] },
  ],
  summary: "Both slides match the blog and read clearly",
};

const settingsFor = (slides = {}) => {
  const settings = clone(DEFAULT_SETTINGS);
  settings.imageGeneration.provider = "openai";
  settings.imageGeneration.openai.enabled = true;
  settings.instagram.imageSource = "photo";
  settings.social.reels.automatic = true;
  settings.social.reels.slides = { ...settings.social.reels.slides, ...slides };
  return validateSettings(settings);
};

const fakeWorld = async ({
  visual = DETAIL_VISUAL,
  review = REVIEW_PASS,
  artChecks = [],
} = {}) => {
  const files = new Map();
  const calls = { edit: [], generate: [], claude: [], reviews: 0, prepare: [] };
  const logo = await fakeLogo();
  files.set(
    "https://res.cloudinary.com/x/catalogue.jpg",
    await fakeArt(800, 800, 3),
  );
  const checks = [...artChecks];
  const paint = async ({ key }) => {
    const url = `https://res.cloudinary.com/x/${key}.png`;
    const buffer = await fakeArt(
      1024,
      1536,
      calls.generate.length + calls.edit.length,
    );
    files.set(url, buffer);
    return { url, buffer, key, model: "gpt-image", costUsd: 0.05 };
  };
  const deps = {
    clock: () => Date.parse("2026-12-19T04:00:00Z"),
    sourceJobs: {
      load: async () => ({
        job: { status: "drafted", draftBy: "2026-12-19T05:00:00Z" },
        outputs: {
          write: {
            primaryKeyword: "water softener electricity",
            banner: {
              eyebrow: "Water tip",
              headline: "Does a softener raise your power bill?",
              subline:
                "Automatic softeners use power mainly while regenerating.",
            },
            blog: {
              title: "Water softener electricity consumption",
              shortDescription: "How much power an automatic softener uses.",
              summary: "An automatic softener uses little power.",
              keyHighlights: [
                "<b>Regeneration</b> is the only powered step",
                "Night regeneration saves water",
              ],
              description:
                "<p>Most softeners use&nbsp;power only while regenerating.</p>",
              productId: "64b000000000000000000001",
              suggestedProductIds: [],
            },
          },
          image: {
            url: "https://res.cloudinary.com/x/illustration.png",
            provider: "claude_svg",
          },
          draft: { blogId: "64b0000000000000000000aa" },
        },
      }),
    },
    repo: {
      loadProductRefs: async (ids) =>
        ids.map((id) => ({
          id,
          title: "Automatic Water Softener 25L",
          category: "Water Softeners",
          photoUrl: "https://res.cloudinary.com/x/catalogue.jpg",
        })),
    },
    recentImages: { list: async () => [] },
    claudeJson: async (args) => {
      calls.claude.push(args);
      if (args.schema === slideReviewSchema) {
        calls.reviews += 1;
        return { data: review, model: "claude" };
      }
      if (args.images?.length)
        return { data: checks.shift() || PASS, model: "claude" };
      return {
        data: {
          caption:
            "Worried a softener will push up your electricity bill?\nIt uses power mainly while regenerating.\n#WaterSoftener #HardWater #AquaKart",
          altText: "A blue water softener with its valve head",
          direction: DIRECTION,
          slides: slideWords(visual),
        },
        model: "claude",
        usage: {},
      };
    },
    imageService: {
      generate: async (r) => {
        calls.generate.push(r);
        return paint(r);
      },
      edit: async (r) => {
        calls.edit.push(r);
        return paint(r);
      },
    },
    download: async (url) => {
      if (!files.has(url)) throw new Error(`no file ${url}`);
      return files.get(url);
    },
    uploader: {
      uploadImage: async (buffer, { publicId }) => {
        const url = `https://res.cloudinary.com/x/${publicId}.jpg`;
        files.set(url, buffer);
        return { secure_url: url, public_id: publicId };
      },
    },
    loadLogo: async () => logo,
    checkFonts: async () => ({ ok: true, missing: [] }),
    drafts: {
      uploadBanner: async ({ buffer }) => ({
        media: { mediaId: `m${buffer.length}` },
      }),
    },
    social: {
      createDraft: async (args) => {
        calls.draft = args;
        return {
          post: { postId: "p1", status: "draft", image: { imageUrl: "u" } },
        };
      },
    },
    socialV2: {
      prepareReel: async (postId, campaign) =>
        calls.prepare.push({ postId, campaign }),
      research: async () => {},
    },
  };
  return { deps, calls, files };
};

const runSquare = async (world, settings, { attempts = 0 } = {}) => {
  const job = { key: "2026-12-19:morning:ig", attempts };
  const outputs = {};
  for (const [name, stage] of [
    ["plan", squarePlanStage],
    ["write", squareWriteStage],
    ["image", squareImageStage],
    ["brand", squareBrandStage],
    ["validate", squareCheckStage],
    ["draft", squareDraftStage],
  ]) {
    const result = await stage({ job, outputs, settings, deps: world.deps });
    outputs[name] = result.output;
  }
  return outputs;
};

test("slide settings: on by default in Reel mode, 7 s per slide for two, 5.5 s for three", () => {
  assert.equal(slideSettings(settingsFor()).count, 2);
  assert.equal(slideSettings(settingsFor()).slideSec, 7);
  assert.equal(slideSettings(settingsFor({ count: 3 })).slideSec, 5.5);
  assert.equal(slideSettings(settingsFor({ slideSec: 6 })).slideSec, 6);
  assert.equal(slideSettings(settingsFor({ enabled: false })), null);
  const single = settingsFor();
  single.social.reels.automatic = false;
  assert.equal(slideSettings(single), null);
  assert.throws(() => settingsFor({ count: 4 }));
  assert.throws(() => settingsFor({ transition: "spin" }));
});

test("slide words: risky CTAs replaced, the last slide always ends with a quiet CTA", () => {
  assert.equal(safeCta("Get 20% off today"), DEFAULT_CTA);
  assert.equal(safeCta("Free installation"), DEFAULT_CTA);
  assert.equal(safeCta("Ask us on WhatsApp"), "Ask us on WhatsApp");
  const words = slideWords(DETAIL_VISUAL);
  words.value[0].cta = null;
  const slides = slideTextFromClaude(words, 2);
  assert.equal(slides.length, 2);
  assert.equal(slides[0].role, "hook");
  assert.match(slides[0].answer, /^Barely/);
  assert.equal(slides[1].cta, DEFAULT_CTA);
  assert.equal(slideTextFromClaude({ hook: words.hook, value: [] }, 2), null);
});

test("blog → two-slide Reel: answer on slide 1, close-up on slide 2 (no extra picture), checked, saved in slide mode", async () => {
  const world = await fakeWorld();
  const outputs = await runSquare(world, settingsFor());
  // The plan carries the blog's words as plain text.
  assert.deepEqual(outputs.plan.slides, { count: 2 });
  assert.equal(
    outputs.plan.highlights[0],
    "Regeneration is the only powered step",
  );
  assert.equal(
    outputs.plan.excerpt,
    "Most softeners use power only while regenerating.",
  );
  assert.match(
    world.calls.claude[0].prompt,
    /2-slide educational Instagram Reel/,
  );
  assert.match(world.calls.claude[0].prompt, /Night regeneration saves water/);
  // The promised discount never reaches the slide.
  assert.equal(outputs.write.slides[1].cta, DEFAULT_CTA);
  // One paid picture only: slide 2 is a close-up cut from it.
  assert.equal(world.calls.edit.length + world.calls.generate.length, 1);
  assert.equal(outputs.image.slides.length, 2);
  assert.equal(outputs.image.slides[0].source, "photo");
  assert.equal(outputs.image.slides[1].source, "detail");
  const crop = await sharp(
    await world.deps.download(outputs.image.slides[1].url),
  ).metadata();
  assert.deepEqual([crop.width, crop.height], [1024, 1536]);
  // Finished slides, their checks and one review call.
  assert.equal(outputs.brand.slides.kept, true);
  assert.equal(outputs.brand.slides.items.length, 2);
  assert.equal(world.calls.reviews, 1);
  const review = world.calls.claude.find((c) => c.schema === slideReviewSchema);
  assert.equal(review.images.length, 2);
  const ids = outputs.validate.checks.map((c) => c.id);
  for (const id of [
    "slide_1_logo_integrity",
    "slide_1_text_contrast",
    "slide_1_safe_margins",
    "slide_2_logo_integrity",
    "slide_2_safe_margins",
    // Cinematic (the default layout): 85:15, watermark, domain, corners.
    "slide_1_text_share",
    "slide_1_visual_share",
    "slide_1_watermark",
    "slide_2_domain",
    "slide_2_corners",
    "slide_review",
  ])
    assert.ok(ids.includes(id), id);
  assert.ok(outputs.validate.checks.every((c) => c.ok));
  assert.equal(outputs.validate.needsReview, undefined);
  // The Reel is saved in slide mode, cinematic, with the rounded reveal.
  const { slides } = world.calls.prepare[0].campaign;
  assert.equal(slides.slides.length, 2);
  assert.equal(slides.layout, "cinematic");
  assert.deepEqual(slides.transition, {
    type: "mask_reveal",
    durationSec: 0.8,
  });
  assert.equal(slides.slides[0].motion, "zoom_in");
  assert.equal(slides.slides[1].motion, "parallax");
  assert.equal(totalDuration(slides.slides, slides.transition), 13.2);
  assert.equal(outputs.draft.status, "draft");
});

test("slide 2 with its own photo: one extra paid picture under its own key, checked once", async () => {
  const world = await fakeWorld({ visual: PHOTO_VISUAL });
  const outputs = await runSquare(world, settingsFor());
  const keys = [...world.calls.edit, ...world.calls.generate].map((r) => r.key);
  assert.deepEqual(keys, [
    "2026-12-19:morning:ig:image:v0",
    "2026-12-19:morning:ig:slide2-image:v0",
  ]);
  assert.equal(outputs.image.slides[1].source, "photo");
  assert.equal(outputs.image.slides[1].check.passed, true);
  assert.equal(outputs.brand.slides.kept, true);
});

test("own photo off or rejected: slide 2 is the close-up of slide 1's photo, with a note", async () => {
  const off = await fakeWorld({ visual: PHOTO_VISUAL });
  const a = await runSquare(off, settingsFor({ extraPictures: false }));
  assert.equal(off.calls.edit.length + off.calls.generate.length, 1);
  assert.equal(a.image.slides[1].source, "detail");
  assert.equal(a.brand.slides.kept, true);

  const rejected = await fakeWorld({
    visual: PHOTO_VISUAL,
    artChecks: [PASS, { ...PASS, relevant: false, score: 3 }],
  });
  const b = await runSquare(rejected, settingsFor());
  assert.equal(b.image.slides[1].source, "detail");
  assert.ok(
    b.validate.warnings.some((w) =>
      /Slide 2: its own photo was rejected/.test(w),
    ),
  );
  assert.equal(b.brand.slides.kept, true);
});

test("editorial layout: without an own photo slide 2 reuses a crop of slide 1's photo", async () => {
  const world = await fakeWorld({ visual: PHOTO_VISUAL });
  const settings = settingsFor({ extraPictures: false });
  settings.social.creative.layout = "editorial";
  const outputs = await runSquare(world, settings);
  assert.equal(outputs.image.slides[1].source, "reuse");
  assert.equal(outputs.brand.slides.kept, true);
  assert.equal(world.calls.prepare[0].campaign.slides.layout, "editorial");
});

test("cinematic: slide 2 that only repeats slide 1 is flagged for review, never a silent single picture", async () => {
  const world = await fakeWorld({
    visual: PHOTO_VISUAL,
    artChecks: [{ ...PASS, detailBox: null }],
  });
  const outputs = await runSquare(world, settingsFor({ extraPictures: false }));
  assert.equal(outputs.image.slides[1].source, "reuse");
  assert.equal(outputs.brand.slides.kept, false);
  assert.match(outputs.brand.slides.reason, /wider crop of slide 1/);
  assert.match(outputs.validate.needsReview, /couldn't be made/);
  assert.ok(outputs.validate.warnings.some((w) => /^NEEDS REVIEW/.test(w)));
  // No Reel is prepared (no single-picture fallback); the draft says so.
  assert.equal(world.calls.prepare.length, 0);
  assert.match(world.calls.draft.notes, /^NEEDS REVIEW/);
  assert.equal(outputs.draft.status, "draft");
});

test("a failed slide review is retried, then the draft is flagged for review (no single-picture Reel)", async () => {
  const review = {
    slides: [
      { relevant: true, readable: true, accurate: true, problems: [] },
      {
        relevant: true,
        readable: true,
        accurate: false,
        problems: ["claims a figure the blog doesn't state"],
      },
    ],
    summary: "Slide 2 is not accurate",
  };
  // Attempts left: the brand stage asks for another try (no new picture).
  await assert.rejects(
    runSquare(await fakeWorld({ review }), settingsFor()),
    (error) => error.code === "SLIDES_NOT_READY" && error.retryable !== false,
  );
  // Last attempt: flagged.
  const world = await fakeWorld({ review });
  const outputs = await runSquare(world, settingsFor(), { attempts: 2 });
  assert.equal(outputs.brand.slides.kept, false);
  assert.match(outputs.validate.needsReview, /Slide review/);
  assert.equal(world.calls.prepare.length, 0);
  assert.equal(outputs.draft.status, "draft");
});

test("slides off: the earlier single-picture Reel, no slide words asked", async () => {
  const world = await fakeWorld();
  const outputs = await runSquare(world, settingsFor({ enabled: false }));
  assert.equal(outputs.plan.slides, undefined);
  assert.doesNotMatch(
    world.calls.claude[0].prompt,
    /educational Instagram Reel/,
  );
  assert.equal(outputs.image.slides, undefined);
  assert.equal(outputs.brand.slides, undefined);
});

test("portrait crop keeps 2:3 and stays inside the picture", async () => {
  const art = await fakeArt(1024, 1536);
  for (const box of [
    { x: 0, y: 0, width: 0.1, height: 0.1 },
    { x: 0.9, y: 0.9, width: 0.1, height: 0.1 },
    { x: 0, y: 0, width: 1, height: 1 },
  ]) {
    const meta = await sharp(await portraitCrop(art, box)).metadata();
    assert.deepEqual([meta.width, meta.height], [1024, 1536]);
  }
});

// --- Reel config and FFmpeg -------------------------------------------------

const ART = (n) => ({
  url: `https://res.cloudinary.com/x/a${n}.jpg`,
  sha256: String(n).repeat(64).slice(0, 64),
  source: "photo",
});

const SLIDES = [
  {
    role: "hook",
    eyebrow: "Power bill",
    headline: "Does a softener raise your power bill?",
    answer: "Barely. It uses power mainly while it regenerates.",
    art: ART(1),
  },
  {
    role: "value",
    eyebrow: "Upkeep",
    headline: "Keep running costs low",
    points: ["Regenerate at night", "Top up salt before it runs out"],
    cta: "Get 50% off",
    art: ART(2),
  },
];

test("slides config: hook needs an answer, value slides need points, durations add up", () => {
  const set = normalizeSlides({ slides: SLIDES });
  assert.equal(set.slides[0].motion, "zoom_in");
  assert.equal(set.slides[1].motion, "parallax");
  // Staff may write their own CTA; only Claude's are made safe.
  assert.equal(set.slides[1].cta, "Get 50% off");
  assert.equal(totalDuration(set.slides, set.transition), 13.2);
  assert.throws(
    () =>
      normalizeSlides({ slides: [{ ...SLIDES[0], answer: "" }, SLIDES[1]] }),
    (e) => e.code === "VALIDATION_FAILED",
  );
  assert.throws(
    () =>
      normalizeSlides({ slides: [SLIDES[0], { ...SLIDES[1], points: ["x"] }] }),
    (e) => e.code === "VALIDATION_FAILED",
  );
  assert.throws(() => normalizeSlides({ slides: [SLIDES[0]] }));
  assert.throws(() =>
    normalizeSlides({
      slides: SLIDES.map((s) => ({ ...s, art: { url: "http://x/y.jpg" } })),
    }),
  );
});

const H = { imageSha: "a".repeat(64), audioSha: null };

test("slide Reel config: own duration, audio optional, hash changes with any slide edit", () => {
  const config = normalizeReelConfig({
    mode: "slides",
    slides: SLIDES,
    audioMode: "none",
  });
  assert.equal(config.mode, "slides");
  assert.equal(config.durationSec, 13.2);
  assert.equal(config.audio, null);
  const edited = normalizeReelConfig({
    mode: "slides",
    slides: [SLIDES[0], { ...SLIDES[1], headline: "Keep upkeep costs low" }],
    audioMode: "none",
  });
  assert.notEqual(reelConfigHash(config, H), reelConfigHash(edited, H));
  const retimed = normalizeReelConfig({
    mode: "slides",
    slides: [SLIDES[0], SLIDES[1]].map((s) => ({ ...s })),
    transition: { type: "fade_navy", durationSec: 0.8 },
    audioMode: "none",
  });
  assert.notEqual(reelConfigHash(config, H), reelConfigHash(retimed, H));
  // A single Reel's hash doesn't change because slides exist.
  const single = normalizeReelConfig({ durationSec: 10, audioMode: "none" });
  assert.equal(single.mode, "single");
  assert.equal(single.slides, undefined);
});

test("slideshow FFmpeg: crossfade at the right offsets, logo overlaid last, silent track without audio", () => {
  const timeline = slideTimeline([{ durationSec: 7 }, { durationSec: 7 }], {
    type: "crossfade",
    durationSec: 0.8,
  });
  assert.deepEqual(timeline.starts, [0, 6.2]);
  assert.equal(timeline.total, 13.2);
  const args = buildSlideshowArgs({
    slides: [
      {
        platePath: "/t/p1.png",
        textPath: "/t/t1.png",
        durationSec: 7,
        motion: "zoom_in",
      },
      {
        platePath: "/t/p2.png",
        textPath: "/t/t2.png",
        durationSec: 7,
        motion: "parallax",
      },
    ],
    logo: { path: "/t/logo.png", x: 700, y: 120 },
    transition: { type: "crossfade", durationSec: 0.8 },
    config: { silentTrack: "aac", fadeVideo: false, audio: null },
    profile: "standard",
    audioPath: null,
    outPath: "/t/out.mp4",
  });
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /xfade=transition=fade:duration=0\.800:offset=6\.200/);
  // The logo is the last overlay: nothing moves it.
  const overlays = graph.split(";").filter((p) => p.includes("overlay="));
  assert.match(overlays.at(-1), /\[4:v\]overlay=x=700:y=120/);
  assert.ok(args.join(" ").includes("anullsrc"));
  const cut = buildSlideshowArgs({
    slides: [
      {
        platePath: "/t/p1.png",
        textPath: "/t/t1.png",
        durationSec: 6,
        motion: "still",
      },
      {
        platePath: "/t/p2.png",
        textPath: "/t/t2.png",
        durationSec: 6,
        motion: "still",
      },
    ],
    logo: { path: "/t/logo.png", x: 700, y: 120 },
    transition: { type: "cut", durationSec: 0.8 },
    config: { silentTrack: "none", fadeVideo: false, audio: null },
    profile: "standard",
    audioPath: null,
    outPath: "/t/out.mp4",
  });
  const cutGraph = cut[cut.indexOf("-filter_complex") + 1];
  assert.match(cutGraph, /concat=n=2/);
  assert.ok(!cut.join(" ").includes("anullsrc"));
});
