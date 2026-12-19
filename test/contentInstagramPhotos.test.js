import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import {
  computePhotoSquareLayout,
  intersects,
  renderPhotoSquare,
} from "../src/content/lib/banner.js";
import {
  buildPhotoPrompt,
  generatePhoto,
  hashDistance,
  imageHash,
  similarScene,
} from "../src/content/lib/photo.js";
import {
  festivalDraftStage,
  festivalImageStage,
  festivalPlanStage,
  festivalWriteStage,
  instagramFestivalChannel,
  squareBrandStage,
  squareCheckStage,
  squareImageStage,
  squarePlanStage,
  squareWriteStage,
} from "../src/content/channels/instagram/stages.js";
import { CONTENT_CHANNELS } from "../src/content/channels/index.js";
import {
  DEFAULT_SETTINGS,
  festivalSlot,
  validateSettings,
} from "../src/content/settings.js";
import {
  blogSettings,
  fakeUploader,
  logoPng,
} from "./support/contentBlogFakes.js";
import {
  createMemoryStore,
  fixedSettings,
  okStages,
  quietLog,
} from "./support/contentQueueFakes.js";

// Gemini (Nano Banana) photos for Instagram squares, festival greeting
// posts, and the duplicate checks (scenes and pictures). Gemini, Claude and
// Cloudinary are fakes here: nothing leaves the process.

const CAPTION =
  "Is your tap water leaving white spots?\n\nHard water builds limescale on taps and kettles.\nA softener or the right RO setup keeps it away.\n\nFollow @aquakart.co.in for more water tips.\n#HardWater #WaterSoftener #Hyderabad #AquaKart";

// Pictures with a pattern (a plain colour hashes to all zeros).
const patternPng = (seed) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#123"/>${Array.from(
        { length: 6 },
        (_, i) =>
          `<rect x="${(seed * 97 + i * 71) % 400}" y="${(seed * 53 + i * 113) % 400}" width="${60 + ((seed + i) % 5) * 20}" height="${40 + ((seed * i) % 7) * 15}" fill="#${((seed * 2654435761 + i * 40503) >>> 8).toString(16).padStart(6, "0").slice(0, 6)}"/>`,
      ).join("")}</svg>`,
    ),
  )
    .png()
    .toBuffer();

// These tests cover the photo layout from before creative system v2
// (social.creative.editorial off); v2 is covered in contentCreativeV2.test.js.
const photoSettings = (instagram = {}) => ({
  ...blogSettings(),
  social: {
    ...(blogSettings().social || DEFAULT_SETTINGS.social),
    creative: { ...DEFAULT_SETTINGS.social.creative, editorial: false },
  },
  instagram: {
    squareDrafts: true,
    imageSource: "gemini_photo",
    photoModel: "gemini-2.5-flash-image",
    ...instagram,
  },
});

const fakeGemini = (pictures) => {
  const calls = [];
  const gemini = async ({ model, prompt }) => {
    calls.push({ model, prompt });
    const buffer = pictures[Math.min(calls.length - 1, pictures.length - 1)];
    if (buffer instanceof Error) throw buffer;
    return { buffer, mimeType: "image/png", provider: "gemini", model };
  };
  gemini.calls = calls;
  return gemini;
};

test("the photo prompt asks for a realistic photo without text or logos", () => {
  const prompt = buildPhotoPrompt({ scene: "a family at a kitchen RO tap" });
  assert.match(prompt, /Photo-realistic/);
  assert.match(prompt, /no text, letters, numbers/);
  assert.match(prompt, /logos/);
  assert.match(
    buildPhotoPrompt({ scene: "x", variation: 2 }),
    /different camera angle/,
  );
});

test("picture hashes: same picture 0 apart, different pictures far apart", async () => {
  const a = await patternPng(1);
  const b = await patternPng(7);
  const hashA = await imageHash(a);
  assert.match(hashA, /^[0-9a-f]{16}$/);
  assert.equal(hashDistance(hashA, await imageHash(a)), 0);
  // A resized copy is still the same picture.
  const smaller = await sharp(a).resize(300, 300).png().toBuffer();
  assert.ok(hashDistance(hashA, await imageHash(smaller)) < 10);
  assert.ok(hashDistance(hashA, await imageHash(b)) >= 10);
});

test("scenes: a near-copy of a recent scene is caught, a new one is not", () => {
  const recent = [
    "A mother fills a steel glass from a wall-mounted RO purifier in a bright Hyderabad kitchen",
  ];
  assert.ok(
    similarScene(
      "A mother filling a steel glass from a wall mounted RO purifier in a bright kitchen in Hyderabad",
      recent,
    ),
  );
  assert.equal(
    similarScene(
      "A technician replaces a sediment filter cartridge on a balcony at sunset",
      recent,
    ),
    null,
  );
});

test("generatePhoto retries with a new angle until the picture is new, then gives up", async () => {
  const old = await patternPng(1);
  const fresh = await patternPng(9);
  const recent = [{ ref: "job-old", hash: await imageHash(old) }];

  const gemini = fakeGemini([old, fresh]);
  const photo = await generatePhoto({
    generate: gemini,
    model: "m",
    scene: "s",
    recent,
  });
  assert.equal(gemini.calls.length, 2);
  assert.equal(photo.variation, 1);
  assert.match(gemini.calls[1].prompt, /Variation 1/);
  assert.equal(photo.tried[0].sameAs, "job-old");

  await assert.rejects(
    generatePhoto({
      generate: fakeGemini([old]),
      model: "m",
      scene: "s",
      recent,
    }),
    (e) => e.code === "DUPLICATE_IMAGE" && e.retryable === true,
  );
});

test("the photo square is 1000x1000 with the logo zone clear of the text", async () => {
  const layout = computePhotoSquareLayout({
    logoWidth: 160,
    logoHeight: 52,
    clearSpaceRatio: 0.25,
  });
  assert.ok(!intersects(layout.logoZone, layout.text));
  const out = await renderPhotoSquare({
    photo: await patternPng(3),
    logo: await logoPng(),
    eyebrow: "Festival greetings",
    headline: "Happy Sankranti",
    subline: "Pure water, happy homes",
    widthPercent: 16,
    clearSpaceRatio: 0.25,
  });
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.width, 1000);
  assert.equal(meta.height, 1000);
  assert.equal(meta.format, "jpeg");
  assert.equal(out.layout.kind, "photo");
  for (const box of out.layout.text)
    assert.ok(!intersects(box, out.layout.logoZone));
});

const BANNER = {
  eyebrow: "Hard water",
  headline: "White Spots on Taps? Here's Why",
  subline: "What hard water does and how to stop it",
};
const source = () => ({
  job: { key: "2026-12-08:morning", status: "drafted", draftBy: new Date() },
  outputs: {
    write: {
      blog: { title: "Hard water spots", shortDescription: "x" },
      banner: { ...BANNER, scene: "tap" },
    },
    image: {
      provider: "svg",
      model: "claude-haiku-5-5",
      url: "https://res.cloudinary.com/demo/raw.png",
    },
    draft: { blogId: "blog9" },
  },
});

test("photo squares: Claude writes a fresh scene, Gemini makes the photo, the white logo goes on top", async () => {
  const recentScenes = [
    "A mother fills a steel glass from a wall-mounted RO purifier in a bright Hyderabad kitchen",
  ];
  const deps = {
    sourceJobs: { load: async () => source() },
    recentImages: {
      list: async () => [{ ref: "j1", hash: null, scene: recentScenes[0] }],
    },
  };
  const plan = (
    await squarePlanStage({
      job: { sourceJob: "k" },
      settings: photoSettings(),
      deps,
    })
  ).output;
  assert.equal(plan.photo, true);
  assert.deepEqual(plan.recentScenes, recentScenes);

  const claude = (scene) => async (args) => {
    claude.prompts.push(args.prompt);
    return {
      data: { caption: CAPTION, altText: "A photo about hard water", scene },
      model: "claude-haiku-5-5",
      usage: {},
    };
  };
  claude.prompts = [];
  // The same scene again is refused (and retried).
  await assert.rejects(
    squareWriteStage({
      outputs: { plan },
      deps: { claudeJson: claude(`${recentScenes[0]}.`) },
    }),
    (e) => e.code === "DUPLICATE_SCENE" && e.retryable !== false,
  );
  assert.match(claude.prompts[0], /clearly different from these recent ones/);
  assert.match(claude.prompts[0], /steel glass/);

  const scene =
    "Close-up of white limescale on a chrome kitchen tap, morning light, a hand wiping it";
  const write = (
    await squareWriteStage({
      outputs: { plan },
      deps: { claudeJson: claude(scene) },
    })
  ).output;
  assert.equal(write.scene, scene);

  const uploader = fakeUploader();
  const gemini = fakeGemini([await patternPng(4)]);
  const image = (
    await squareImageStage({
      job: { attempts: 0 },
      outputs: { plan, write },
      settings: photoSettings(),
      deps: { images: { gemini }, uploader, recentImages: deps.recentImages },
    })
  ).output;
  assert.equal(image.kind, "photo");
  assert.equal(image.provider, "gemini");
  assert.equal(gemini.calls[0].model, "gemini-2.5-flash-image");
  assert.match(gemini.calls[0].prompt, /limescale/);
  assert.match(image.hash, /^[0-9a-f]{16}$/);
  assert.equal(image.scene, scene);
  assert.match(uploader.uploads[0].publicId, /^aquakart\/content\/photo\//);

  const logos = [];
  const settings = photoSettings();
  const brand = await squareBrandStage({
    outputs: { plan, write, image },
    settings,
    deps: {
      checkFonts: async () => ({ ok: true, missing: [] }),
      download: async () => patternPng(4),
      loadLogo: async (url) => {
        logos.push(url);
        return logoPng();
      },
      uploader,
    },
  });
  assert.deepEqual(logos, [settings.images.logo.whiteUrl]);
  assert.equal(brand.output.layout.kind, "photo");
  assert.equal(brand.output.width, 1000);
});

test("a failing Gemini retries, then the square falls back to the blog illustration", async () => {
  const plan = (
    await squarePlanStage({
      job: { sourceJob: "k" },
      settings: photoSettings(),
      deps: { sourceJobs: { load: async () => source() } },
    })
  ).output;
  const write = { scene: "A technician on a balcony", caption: CAPTION };
  const deps = {
    images: { gemini: fakeGemini([new Error("Gemini 429: quota")]) },
    uploader: fakeUploader(),
  };
  await assert.rejects(
    squareImageStage({
      job: { attempts: 0 },
      outputs: { plan, write },
      settings: photoSettings(),
      deps,
    }),
    (e) => e.retryable !== false && /quota/.test(e.message),
  );
  const last = (
    await squareImageStage({
      job: { attempts: 2 },
      outputs: { plan, write },
      settings: photoSettings(),
      deps,
    })
  ).output;
  assert.equal(last.kind, "illustration");
  assert.equal(last.url, plan.illustrationUrl);
  assert.match(last.fallback, /quota/);

  const check = await squareCheckStage({
    outputs: {
      image: last,
      write,
      brand: {
        url: "u",
        width: 1000,
        height: 1000,
        layout: { logoZone: {} },
      },
    },
  });
  assert.match(check.output.warnings[0], /used the blog illustration/);
});

test("festival settings: defaults are valid, the same festival twice on a date is refused", () => {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  assert.ok(validateSettings(base).festivals.list.length >= 5);
  assert.equal(festivalSlot("Makar Sankranti"), "fest-makar-sankranti");
  const twice = {
    ...base,
    festivals: {
      ...base.festivals,
      list: [
        { name: "Diwali", date: "2027-10-29", enabled: true },
        { name: "diwali ", date: "2027-10-29", enabled: true },
      ],
    },
  };
  assert.throws(
    () => validateSettings(twice),
    (e) => /listed twice/.test(e.details?.["festivals.list.1.name"]),
  );
  const badDate = {
    ...base,
    festivals: {
      ...base.festivals,
      list: [{ name: "Holi", date: "2027-02-30", enabled: true }],
    },
  };
  assert.throws(() => validateSettings(badDate), /Not a real date/);
});

const festivalDispatcher = (now, festivals) => {
  const store = createMemoryStore();
  const dispatcher = createContentDispatcher({
    store,
    settingsService: {
      getContentSettings: async () => fixedSettings({ slots: [], festivals }),
    },
    channels: {
      instagram_festival: { name: "instagram_festival", stages: okStages() },
    },
    owner: "test-owner",
    clock: () => now,
    log: quietLog,
  });
  return { store, dispatcher };
};

const FESTIVALS = {
  enabled: true,
  leadDays: 2,
  postAt: "08:00",
  list: [
    { name: "Christmas", date: "2026-12-25", enabled: true },
    { name: "Makar Sankranti", date: "2027-01-14", enabled: true },
    { name: "Ugadi", date: "2027-04-07", enabled: false },
  ],
};

test("festival posts are planned leadDays before, once per festival and date", async () => {
  // 23 Dec 2026, 10:00 IST: Christmas is 2 days away.
  const now = Date.parse("2026-12-23T04:30:00.000Z");
  const { store, dispatcher } = festivalDispatcher(now, FESTIVALS);
  await dispatcher.run();
  const jobs = store.jobs.filter((j) => j.channel === "instagram_festival");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].key, "2026-12-25:fest-christmas");
  assert.equal(jobs[0].kind, "social");
  assert.deepEqual(jobs[0].festival, { name: "Christmas", date: "2026-12-25" });
  // Planned for 08:00 IST on the day.
  assert.equal(jobs[0].draftBy.toISOString(), "2026-12-25T02:30:00.000Z");

  await dispatcher.run();
  assert.equal(
    store.jobs.filter((j) => j.key === "2026-12-25:fest-christmas").length,
    1,
  );
});

test("no festival posts too early, after post time, disabled or switched off", async () => {
  const early = festivalDispatcher(
    Date.parse("2026-12-20T04:30:00.000Z"),
    FESTIVALS,
  );
  await early.dispatcher.run();
  assert.equal(early.store.jobs.length, 0);

  const late = festivalDispatcher(
    Date.parse("2026-12-25T03:00:00.000Z"), // 08:30 IST on the day
    FESTIVALS,
  );
  await late.dispatcher.run();
  assert.equal(late.store.jobs.length, 0);

  const disabled = festivalDispatcher(
    Date.parse("2027-04-06T04:30:00.000Z"),
    FESTIVALS,
  );
  await disabled.dispatcher.run();
  assert.equal(disabled.store.jobs.length, 0);

  const off = festivalDispatcher(Date.parse("2026-12-23T04:30:00.000Z"), {
    ...FESTIVALS,
    enabled: false,
  });
  await off.dispatcher.run();
  assert.equal(off.store.jobs.length, 0);
});

test("festival stages: greeting by Claude, photo by Gemini, draft with the festival as origin", async () => {
  assert.equal(CONTENT_CHANNELS.instagram_festival, instagramFestivalChannel);
  const job = {
    key: "2027-01-14:fest-makar-sankranti",
    attempts: 0,
    draftBy: new Date("2027-01-14T02:30:00Z"),
    festival: {
      name: "Makar Sankranti",
      date: "2027-01-14",
      note: "Harvest festival, kites",
    },
  };
  const plan = (
    await festivalPlanStage({
      job,
      settings: photoSettings(),
      deps: { recentImages: { list: async () => [] } },
    })
  ).output;
  assert.equal(plan.title, "Makar Sankranti 2027 greeting");
  assert.equal(plan.scheduledFor, "2027-01-14T02:30:00.000Z");

  let prompt;
  const write = (
    await festivalWriteStage({
      outputs: { plan },
      deps: {
        claudeJson: async (args) => {
          prompt = args.prompt;
          assert.match(args.system, /never show\s+deities/);
          return {
            data: {
              eyebrow: "AquaKart wishes you",
              headline: "Happy Makar Sankranti",
              subline: "Pure water, happy homes",
              scene:
                "Children flying colourful kites on a Hyderabad rooftop at sunrise, a steel water bottle beside them",
              caption:
                "Happy Makar Sankranti from all of us at AquaKart!\nMay the new harvest bring health and joy to your home.\n\n#HappySankranti #AquaKart #Hyderabad #Sankranti #Kites",
              altText: "Children flying kites on a rooftop with a greeting",
            },
            model: "claude-haiku-5-5",
            usage: {},
          };
        },
      },
    })
  ).output;
  assert.match(prompt, /Makar Sankranti/);
  assert.match(prompt, /Harvest festival, kites/);
  assert.equal(write.banner.headline, "Happy Makar Sankranti");

  const uploader = fakeUploader();
  const image = (
    await festivalImageStage({
      outputs: { plan, write },
      settings: photoSettings(),
      deps: {
        images: { gemini: fakeGemini([await patternPng(5)]) },
        uploader,
        recentImages: { list: async () => [] },
      },
    })
  ).output;
  assert.equal(image.kind, "photo");

  const created = [];
  const draft = await festivalDraftStage({
    job,
    outputs: {
      plan,
      write,
      image,
      brand: {
        url: "https://res.cloudinary.com/demo/sq.jpg",
        sha256: "f".repeat(64),
      },
    },
    deps: {
      download: async () => Buffer.from("jpeg"),
      drafts: { uploadBanner: async () => ({ media: { mediaId: "m2" } }) },
      social: {
        createDraft: async (args) => {
          created.push(args);
          return { post: { postId: "p9", status: "draft" } };
        },
      },
    },
  });
  assert.equal(draft.output.postId, "p9");
  assert.equal(created[0].title, "Makar Sankranti 2027 greeting");
  assert.equal(created[0].scheduledFor, "2027-01-14T02:30:00.000Z");
  assert.deepEqual(created[0].origin, {
    imageProvider: "gemini",
    imageModel: "gemini-2.5-flash-image",
    captionModel: "claude-haiku-5-5",
    contentJob: "2027-01-14:fest-makar-sankranti",
    festival: "Makar Sankranti",
  });
});

test("Reel mode: one photo is branded as a 4:5 feed picture (the post) and 9:16 Reel artwork, both stored with the draft", async () => {
  const { studioDraftStage } =
    await import("../src/content/channels/instagram/stages.js");
  const uploader = fakeUploader();
  const settings = photoSettings();
  const image = {
    kind: "photo",
    portrait: true,
    provider: "openai",
    model: "gpt-image-2.6-flare",
    url: "https://res.cloudinary.com/demo/photo.png",
  };
  const write = {
    banner: BANNER,
    caption: CAPTION,
    altText: "Filter tanks on a terrace",
    model: "claude-haiku-5-5",
  };
  const brand = (
    await squareBrandStage({
      outputs: { write, image },
      settings,
      deps: {
        checkFonts: async () => ({ ok: true, missing: [] }),
        download: async () => patternPng(5),
        loadLogo: async () => logoPng(),
        uploader,
      },
    })
  ).output;
  // The post's picture fits Instagram's feed (4:5).
  assert.equal(brand.width, 1080);
  assert.equal(brand.height, 1350);
  assert.equal(brand.layout.frame, "feed");
  for (const box of brand.layout.text)
    assert.ok(!intersects(box, brand.layout.logoZone));
  // The Reel/Story artwork from the same photo (no second paid picture).
  assert.equal(brand.reel.width, 1080);
  assert.equal(brand.reel.height, 1920);
  assert.equal(brand.reel.layout.frame, "reel");
  assert.deepEqual(
    uploader.uploads.map((u) => u.publicId.split("/").slice(0, 3).join("/")),
    ["aquakart/content/feed", "aquakart/content/reel-art"],
  );
  const check = await squareCheckStage({ outputs: { brand, write, image } });
  assert.ok(check.output.checks.some((c) => c.id === "feed_size" && c.ok));
  assert.ok(check.output.checks.some((c) => c.id === "reel_art" && c.ok));

  const banners = [];
  const drafts = [];
  await studioDraftStage({
    job: { key: "2026-12-11:studio-x" },
    outputs: {
      plan: { title: "Why a softener", topic: "softener and sand filter" },
      write,
      image,
      brand,
    },
    settings,
    deps: {
      download: async (url) => Buffer.from(url),
      drafts: {
        uploadBanner: async ({ idempotencyKey }) => {
          banners.push(idempotencyKey);
          return { media: { mediaId: `m${banners.length}` } };
        },
      },
      social: {
        createDraft: async (args) => {
          drafts.push(args);
          return { post: { postId: "p1", status: "draft" } };
        },
      },
    },
  });
  assert.match(banners[0], /:square:/);
  assert.match(banners[1], /:reel-art:/);
  assert.equal(drafts[0].mediaId, "m1");
  assert.equal(drafts[0].reelArtworkMediaId, "m2");
  assert.equal(
    drafts[0].reelArtwork,
    false,
    "the poster itself is a feed shape",
  );
});
