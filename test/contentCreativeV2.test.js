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
  studioImageStage,
  studioPlanStage,
  isEditorial,
} from "../src/content/channels/instagram/stages.js";
import { buildArtPrompt } from "../src/content/creative/artPrompt.js";
import {
  directionFromLegacyConcept,
  keepKnownCatalogueIds,
  normalizeDirection,
} from "../src/content/creative/direction.js";
import {
  computeEditorialLayout,
  contrastRatio,
  renderEditorial,
} from "../src/content/creative/editorial.js";
import {
  COMPOSITION_IDS,
  EDITORIAL_FRAMES,
  productLooksFor,
} from "../src/content/creative/system.js";
import {
  compositeCheckRows,
  judgeArtwork,
} from "../src/content/creative/visualCheck.js";
import { DEFAULT_SETTINGS, validateSettings } from "../src/content/settings.js";
import { buildRenderArgs, motionRegion } from "../src/social/reels/ffmpeg.js";
import {
  normalizeReelConfig,
  profileOf,
} from "../src/social/reels/settings.js";

// Creative system v2. No paid calls: Claude, GPT Image, Cloudinary and the
// social tools are fakes; the sharp rendering and checks are real.

const clone = (value) => JSON.parse(JSON.stringify(value));

// A stand-in artwork: dark room with a tall vessel and a brine tank where
// the products should sit (the frame's focus band).
const fakeArt = (width, height, seed = 0) =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2b3e4f"/><stop offset="1" stop-color="#0c141b"/></linearGradient></defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect x="${width * (0.32 + seed * 0.01)}" y="${height * 0.14}" width="${width * 0.2}" height="${height * 0.44}" rx="${width * 0.09}" fill="#1f5fb8"/>
  <rect x="${width * 0.35}" y="${height * 0.1}" width="${width * 0.14}" height="${height * 0.06}" rx="10" fill="#d8dde2"/>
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
  message:
    "An automatic softener uses very little electricity, mostly while it regenerates",
  composition: "technical_spotlight",
  compositionReason:
    "The valve head is where the electricity goes; a close look explains it",
  subjects: [
    {
      name: "automatic water softener",
      look: "a tall blue FRP resin vessel with a round electronic control valve head on top, beside a white brine tank",
      catalogueId: "64b000000000000000000001",
      role: "hero",
    },
    {
      name: "brine tank",
      look: "a white plastic tank with a lid holding softener salt",
      catalogueId: "not-in-the-list",
      role: "secondary",
    },
  ],
  humanPresence: { needed: false, reason: "A product detail needs no person" },
  people: "a homeowner",
  scene:
    "A softener in a clean tiled utility room, camera low at three-quarter angle, the valve head catching a soft side light",
  lighting: "soft directional daylight from the left with a cool rim light",
  background: "dark slate tiles and a polished concrete floor",
  detail: {
    subject: "the control valve head",
    why: "it is the only powered part",
  },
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
  productBox: { x: 0.3, y: 0.08, width: 0.46, height: 0.52 },
  detailBox: { x: 0.33, y: 0.08, width: 0.2, height: 0.14 },
  summary: "A blue softener with its valve head in a dark utility room",
};

// --- design system --------------------------------------------------------

test("the eight composition styles and product looks for the sample topics", () => {
  assert.deepEqual(COMPOSITION_IDS, [
    "product_showcase",
    "technical_spotlight",
    "problem_solution",
    "product_comparison",
    "installation_showcase",
    "human_interaction",
    "maintenance_education",
    "seasonal_festival",
  ]);
  const ids = (text) => productLooksFor(text).map((l) => l.id);
  assert.deepEqual(ids("Water softener electricity consumption"), ["softener"]);
  assert.deepEqual(ids("Automatic vs manual water softeners"), [
    "softener_automatic",
    "softener_manual",
  ]);
  assert.deepEqual(ids("Water softener salt maintenance"), [
    "softener",
    "brine_tank",
  ]);
  assert.deepEqual(ids("Sand filter installation"), ["sand_filter"]);
  assert.deepEqual(ids("Iron removal filters"), ["iron_filter"]);
  // Under-counter RO never gets the wall-mounted look unless asked.
  assert.deepEqual(ids("Under-counter RO purifiers"), ["ro_under_counter"]);
  assert.deepEqual(ids("Hard-water stains in bathrooms"), [
    "hard_water_stains",
  ]);
  assert.deepEqual(ids("Whole-house water treatment"), ["whole_house"]);
  assert.ok(ids("Choosing a 25L or 40L softener").includes("softener_sizes"));
});

test("direction: people only when needed, unknown catalogue ids dropped, legacy concepts converted", () => {
  const direction = keepKnownCatalogueIds(normalizeDirection(DIRECTION), [
    { id: "64b000000000000000000001", title: "Auto softener" },
  ]);
  assert.equal(direction.version, 2);
  assert.equal(direction.people, null); // humanPresence.needed is false
  assert.equal(direction.subjects[0].catalogueId, "64b000000000000000000001");
  assert.equal(direction.subjects[1].catalogueId, null);
  assert.equal(normalizeDirection({ scene: "x", subjects: [] }), null);
  const legacy = directionFromLegacyConcept({
    headline: "Hard water stains",
    scene: "A kitchen tap with limescale",
    subjects: [{ name: "tap", look: "a chrome kitchen tap with white crust" }],
    people: "A woman wiping the tap",
  });
  assert.equal(legacy.composition, "human_interaction");
  assert.equal(legacy.humanPresence.needed, true);
  assert.equal(directionFromLegacyConcept({ scene: "x" }), null);
});

test("art prompt: aspect-aware framing, the hero first, no text or logos, no people unless needed", () => {
  const direction = normalizeDirection(DIRECTION);
  const square = buildArtPrompt({ direction, frame: EDITORIAL_FRAMES.square });
  const reel = buildArtPrompt({
    direction,
    frame: EDITORIAL_FRAMES.reel,
    references: [{}],
    variation: 1,
    retryNote: "the product is not prominent enough",
  });
  assert.match(square, /square 1:1 frame/);
  assert.match(reel, /portrait 2:3 frame/);
  assert.match(square, /HERO PRODUCT .*automatic water softener/);
  assert.match(square, /Technical spotlight/);
  assert.match(square, /No people, no hands, no faces/);
  assert.match(square, /no text, letters, numbers, labels.*logos, watermarks/);
  assert.match(square, /control valve head is clearly visible/);
  assert.match(reel, /reference image shows the real catalogue product/);
  assert.match(reel, /leave out any printed text, labels, stickers and logos/);
  assert.match(reel, /Avoid these problems.*not prominent enough/);
  assert.match(reel, /Variation 1/);
  const withPerson = buildArtPrompt({
    direction: normalizeDirection({
      ...DIRECTION,
      composition: "human_interaction",
      humanPresence: { needed: true, reason: "servicing" },
      people: "a technician checking the valve",
    }),
    frame: EDITORIAL_FRAMES.feed,
  });
  assert.match(
    withPerson,
    /Person: a technician checking the valve.*never covers it/,
  );
});

test("visual check verdicts: each problem rejects; small doubts only warn", () => {
  const direction = normalizeDirection(DIRECTION);
  assert.equal(judgeArtwork(PASS, direction).passed, true);
  const cases = [
    [{ relevant: false }, /topic/],
    [{ productPresent: false }, /hero product is missing/],
    [{ productAccuracy: "wrong" }, /not physically accurate/],
    [{ productProminence: "weak" }, /not prominent/],
    [{ peopleVisible: true }, /person appears/],
    [{ peopleObscureProduct: true }, /covers the product/],
    [{ textOrLogoVisible: true }, /text or a logo/],
    [{ defects: true }, /defects/],
    [{ score: 4 }, /below 6/],
  ];
  for (const [change, pattern] of cases) {
    const verdict = judgeArtwork({ ...PASS, ...change }, direction);
    assert.equal(verdict.passed, false, JSON.stringify(change));
    assert.match(verdict.failures.join("; "), pattern);
  }
  const doubtful = judgeArtwork(
    { ...PASS, productAccuracy: "doubtful", brandFit: false },
    direction,
  );
  assert.equal(doubtful.passed, true);
  assert.equal(doubtful.warnings.length, 2);
  // A person is fine when the direction asked for one.
  const human = normalizeDirection({
    ...DIRECTION,
    humanPresence: { needed: true, reason: "x" },
  });
  assert.equal(
    judgeArtwork({ ...PASS, peopleVisible: true }, human).passed,
    true,
  );
});

// --- editorial renderer ---------------------------------------------------

test("editorial layout: headline left and logo right in the same band, inside the safe area", () => {
  for (const frame of Object.values(EDITORIAL_FRAMES)) {
    const layout = computeEditorialLayout({
      frame,
      logoWidth: Math.round(frame.width * 0.18),
      logoHeight: Math.round(frame.width * 0.05),
      clearSpaceRatio: 0.25,
    });
    assert.ok(layout.logo.x > layout.text.x + layout.text.width, frame.id);
    assert.ok(layout.logo.y >= layout.band.y, frame.id);
    assert.ok(layout.fadeEnd < layout.band.y, frame.id);
    if (frame.id === "reel") {
      // Clear of Instagram's profile row and caption/buttons.
      assert.ok(layout.band.y + layout.band.height <= frame.height * 0.8);
      assert.ok(layout.logo.x + layout.logo.width <= frame.width * 0.94);
    }
  }
  // Navy and white: well above WCAG AA.
  assert.ok(
    contrastRatio({ r: 255, g: 255, b: 255 }, { r: 4, g: 25, b: 43 }) > 15,
  );
});

test("editorial render: exact sizes, original logo untouched, readable text, inset beside the product", async () => {
  const logo = await fakeLogo();
  const results = {};
  for (const [frame, w, h] of [
    ["square", 1024, 1024],
    ["feed", 1024, 1536],
    ["reel", 1024, 1536],
  ]) {
    const rendered = await renderEditorial({
      art: await fakeArt(w, h),
      logo,
      eyebrow: "Water tip",
      headline: "Does a softener raise your power bill?",
      subline: "Automatic softeners use power mainly while regenerating.",
      widthPercent: 18,
      clearSpaceRatio: 0.25,
      frame,
      detailBox: PASS.detailBox,
      productBox: PASS.productBox,
    });
    results[frame] = rendered;
    const f = EDITORIAL_FRAMES[frame];
    assert.equal(rendered.width, f.width);
    assert.equal(rendered.height, f.height);
    assert.ok(rendered.bytes <= f.maxBytes);
    assert.equal(rendered.layout.kind, "editorial");
    assert.equal(rendered.layout.version, 2);
    assert.equal(rendered.checks.logo.ok, true, frame);
    assert.ok(rendered.checks.logo.aspectDrift <= 0.02);
    assert.equal(rendered.checks.contrast.ok, true, frame);
    assert.equal(rendered.checks.safeMargins.ok, true, frame);
    assert.equal(rendered.checks.inset, "placed");
    // The inset never covers the product box.
    const { inset, art } = rendered.layout;
    const product = {
      x: art.x + PASS.productBox.x * art.width,
      w: PASS.productBox.width * art.width,
    };
    const overlap = Math.max(
      0,
      Math.min(inset.x + inset.width, product.x + product.w) -
        Math.max(inset.x, product.x),
    );
    assert.ok(overlap <= product.w * 0.5, frame);
    assert.ok(inset.y + inset.height <= rendered.layout.motionArea.height);
    // Logo pixels match the original file resized (no recolouring).
    const { logo: box } = rendered.layout;
    const expected = await sharp(logo)
      .resize({ width: box.width })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const actual = await sharp(rendered.buffer)
      .extract({
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
      })
      .raw()
      .toBuffer();
    // Where the logo is opaque, the image shows the logo's own colour.
    let checked = 0;
    let off = 0;
    for (let i = 0; i < expected.data.length / 4; i += 1) {
      if (expected.data[i * 4 + 3] < 250) continue;
      checked += 1;
      for (let c = 0; c < 3; c += 1)
        off += Math.abs(expected.data[i * 4 + c] - actual[i * 3 + c]);
    }
    assert.ok(checked > 1000);
    assert.ok(off / (checked * 3) < 6, `${frame} logo colour drift`);
  }
  const rows = compositeCheckRows(results.feed, "Picture");
  assert.deepEqual(
    rows.map((r) => [r.id, r.ok]),
    [
      ["Picture_logo_integrity", true],
      ["Picture_text_contrast", true],
      ["Picture_safe_margins", true],
    ],
  );
  // An inset that would cover the product is left out.
  const covered = await renderEditorial({
    art: await fakeArt(1024, 1024),
    logo,
    headline: "Sand filter installation",
    widthPercent: 18,
    clearSpaceRatio: 0.25,
    frame: "square",
    detailBox: PASS.detailBox,
    productBox: { x: 0, y: 0.05, width: 1, height: 0.6 },
  });
  assert.equal(covered.layout.inset, null);
  assert.match(covered.checks.inset, /dropped/);
});

// --- full blog square pipeline with fakes ---------------------------------

const settingsV2 = (creative = {}) => {
  const settings = clone(DEFAULT_SETTINGS);
  settings.imageGeneration.provider = "openai";
  settings.imageGeneration.openai.enabled = true;
  settings.instagram.imageSource = "photo";
  settings.social.reels.automatic = true;
  settings.social.creative = { ...settings.social.creative, ...creative };
  return validateSettings(settings);
};

const fakeWorld = async ({ verdicts = [PASS] } = {}) => {
  const files = new Map();
  const calls = { generate: [], edit: [], claude: [], checks: 0, prepare: [] };
  const art = await fakeArt(1024, 1536);
  const logo = await fakeLogo();
  const catalogue = await fakeArt(800, 800, 3);
  files.set("https://res.cloudinary.com/x/catalogue.jpg", catalogue);
  const queue = [...verdicts];
  const paint = async ({ key, prompt, references }) => {
    const url = `https://res.cloudinary.com/x/${key}.png`;
    // Each try is a slightly different picture.
    const buffer = await fakeArt(
      1024,
      1536,
      calls.generate.length + calls.edit.length,
    );
    files.set(url, buffer);
    return {
      url,
      buffer,
      key,
      model: "gpt-image-2.6",
      costUsd: 0.05,
      prompt,
      references,
    };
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
          brand: "Aquakart",
          category: "Water Softeners",
          photoUrl: "https://res.cloudinary.com/x/catalogue.jpg",
        })),
    },
    recentImages: { list: async () => [] },
    claudeJson: async (args) => {
      calls.claude.push(args);
      if (args.images?.length) {
        calls.checks += 1;
        return { data: queue.shift() || PASS, model: "claude-opus-5-5" };
      }
      return {
        data: {
          caption:
            "Worried a softener will push up your electricity bill?\nMost of the time it just waits.\nIt uses power mainly while regenerating.\nDM us for a free water test.\n#WaterSoftener #HardWater #Hyderabad #AquaKart #WaterTips",
          altText: "A blue water softener with its valve head, headline below",
          direction: DIRECTION,
        },
        model: "claude-opus-5-5",
        usage: {},
      };
    },
    imageService: {
      generate: async (request) => {
        calls.generate.push(request);
        return paint(request);
      },
      edit: async (request) => {
        calls.edit.push(request);
        return paint(request);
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
  return { deps, calls, files, art };
};

const runSquare = async (
  world,
  settings,
  job = { key: "2026-12-19:morning:ig", attempts: 0 },
) => {
  const outputs = {};
  const steps = [
    ["plan", squarePlanStage],
    ["write", squareWriteStage],
    ["image", squareImageStage],
    ["brand", squareBrandStage],
    ["validate", squareCheckStage],
    ["draft", squareDraftStage],
  ];
  for (const [name, stage] of steps) {
    const result = await stage({ job, outputs, settings, deps: world.deps });
    outputs[name] = result.output;
  }
  return outputs;
};

test("blog square v2: direction → catalogue reference → checked artwork → editorial 4:5 + 9:16 → validated draft", async () => {
  const world = await fakeWorld();
  const outputs = await runSquare(world, settingsV2());
  assert.equal(outputs.plan.creative, true);
  assert.equal(outputs.plan.products[0].title, "Automatic Water Softener 25L");
  assert.equal(outputs.plan.category, "Water Softeners");
  // Claude saw the catalogue product and the looks library.
  assert.match(
    world.calls.claude[0].prompt,
    /catalogueId: 64b000000000000000000001/,
  );
  assert.match(world.calls.claude[0].prompt, /technical_spotlight/);
  assert.equal(outputs.write.creative.version, 2);
  assert.equal(outputs.write.direction.composition, "technical_spotlight");
  assert.equal(outputs.write.direction.people, null);
  // One paid picture, an edit with the catalogue photo as reference.
  assert.equal(world.calls.generate.length, 0);
  assert.equal(world.calls.edit.length, 1);
  assert.equal(world.calls.edit[0].references.length, 1);
  assert.equal(world.calls.edit[0].size, "1024x1536");
  assert.equal(world.calls.edit[0].key, "2026-12-19:morning:ig:image:v0");
  assert.match(world.calls.edit[0].prompt, /portrait 2:3 frame/);
  assert.equal(world.calls.checks, 1);
  assert.equal(outputs.image.check.passed, true);
  assert.deepEqual(outputs.image.catalogueReferences, [
    {
      productId: "64b000000000000000000001",
      title: "Automatic Water Softener 25L",
    },
  ]);
  assert.ok(isEditorial(outputs));
  // Feed picture and Reel artwork, both editorial, both checked.
  assert.equal(outputs.brand.width, 1080);
  assert.equal(outputs.brand.height, 1350);
  assert.equal(outputs.brand.layout.kind, "editorial");
  assert.equal(outputs.brand.reel.width, 1080);
  assert.equal(outputs.brand.reel.height, 1920);
  const ids = outputs.validate.checks.map((c) => c.id);
  for (const id of [
    "Picture_logo_integrity",
    "Picture_text_contrast",
    "Picture_safe_margins",
    "Reel artwork_logo_integrity",
    // Cinematic (composition v4, the default layout).
    "Picture_text_share",
    "Picture_visual_share",
    "Picture_watermark",
    "Picture_domain",
    "Picture_corners",
    "Reel artwork_watermark",
    "visual_check",
    "feed_size",
    "reel_art",
  ])
    assert.ok(ids.includes(id), id);
  assert.ok(outputs.validate.checks.every((c) => c.ok));
  // Draft only (never published), with the Reel's still-text motion area.
  assert.equal(outputs.draft.status, "draft");
  assert.equal(world.calls.draft.reelArtwork, false);
  const { campaign } = world.calls.prepare[0];
  assert.equal(campaign.creative.version, 2);
  assert.equal(campaign.creative.motion, "slow_zoom_in");
  // Cinematic: the photo above the text inside the rounded card.
  assert.equal(outputs.brand.layout.style, "cinematic");
  assert.equal(campaign.creative.motionArea.y, 36);
  assert.ok(campaign.creative.motionArea.height < 1920 * 0.75);
});

test("a rejected picture is made again once (new key, problems named); never used", async () => {
  const world = await fakeWorld({
    verdicts: [{ ...PASS, productProminence: "weak", score: 5 }, PASS],
  });
  const outputs = await runSquare(
    world,
    settingsV2({ productReferences: false }),
  );
  assert.equal(world.calls.generate.length, 2);
  assert.deepEqual(
    world.calls.generate.map((c) => c.key),
    ["2026-12-19:morning:ig:image:v0", "2026-12-19:morning:ig:image:v1"],
  );
  assert.match(
    world.calls.generate[1].prompt,
    /Avoid these problems.*not prominent/,
  );
  assert.equal(outputs.image.variation, 1);
  assert.equal(outputs.image.rejected.length, 1);
  assert.match(
    outputs.validate.warnings.join(" "),
    /1 earlier picture was rejected/,
  );
});

test("every picture rejected: the blog square falls back to its own illustration on the last attempt", async () => {
  const bad = { ...PASS, relevant: false, score: 3 };
  const world = await fakeWorld({ verdicts: [bad, bad, bad, bad] });
  const settings = settingsV2({ productReferences: false });
  const job = { key: "2026-12-19:evening:ig", attempts: 0 };
  const outputs = {};
  outputs.plan = (
    await squarePlanStage({ job, outputs, settings, deps: world.deps })
  ).output;
  outputs.write = (
    await squareWriteStage({ job, outputs, settings, deps: world.deps })
  ).output;
  // Last attempt: the stage keeps the post with the blog's illustration.
  const last = await squareImageStage({
    job: { ...job, attempts: 99 },
    outputs,
    settings,
    deps: world.deps,
  });
  assert.equal(last.output.kind, "illustration");
  assert.match(last.output.fallback, /Rejected by the visual check/);
  assert.equal(world.calls.generate.length, 2); // maxImageTries
  assert.equal(isEditorial({ ...outputs, image: last.output }), false);
});

test("Image studio v2: a rejected-only run fails clearly and never becomes a draft", async () => {
  const bad = { ...PASS, textOrLogoVisible: true };
  const world = await fakeWorld({ verdicts: [bad, bad] });
  const settings = settingsV2({ productReferences: false });
  const job = {
    key: "2026-12-19:studio-abc12345",
    attempts: 0,
    studio: { topic: "Sand filter installation" },
  };
  const plan = (await studioPlanStage({ job, settings, deps: world.deps }))
    .output;
  assert.equal(plan.creative, true);
  await assert.rejects(
    studioImageStage({
      job,
      outputs: {
        plan,
        write: {
          banner: { headline: "Sand filters, fitted right" },
          scene: DIRECTION.scene,
          direction: normalizeDirection(DIRECTION),
          creative: { version: 2 },
        },
      },
      settings,
      deps: world.deps,
    }),
    (e) =>
      e.code === "VISUAL_CHECK_FAILED" &&
      e.retryable === false &&
      /text or a logo/.test(e.message),
  );
});

test("visual check off: the post says so and nothing is checked", async () => {
  const world = await fakeWorld();
  const outputs = await runSquare(
    world,
    settingsV2({ visualCheck: false, productReferences: false }),
  );
  assert.equal(world.calls.checks, 0);
  assert.equal(outputs.image.check.skipped, true);
  assert.match(
    outputs.validate.warnings.join(" "),
    /visual check is switched off/,
  );
});

test("editorial off keeps the earlier photo layout", async () => {
  const world = await fakeWorld();
  const settings = settingsV2({ editorial: false });
  const job = { key: "k", attempts: 0 };
  const plan = (
    await squarePlanStage({ job, outputs: {}, settings, deps: world.deps })
  ).output;
  assert.equal(plan.creative, false);
});

test("settings: creative defaults and limits", () => {
  assert.deepEqual(DEFAULT_SETTINGS.social.creative, {
    editorial: true,
    layout: "cinematic",
    productReferences: true,
    visualCheck: true,
    maxImageTries: 2,
  });
  const settings = clone(DEFAULT_SETTINGS);
  settings.social.creative.maxImageTries = 4;
  assert.throws(() => validateSettings(settings));
  const layout = clone(DEFAULT_SETTINGS);
  layout.social.creative.layout = "poster";
  assert.throws(() => validateSettings(layout));
});

// --- Reel motion ------------------------------------------------------------

test("Reel zoom moves only the picture area; text and logo stay still", () => {
  const profile = profileOf("standard");
  assert.deepEqual(motionRegion({ top: 0, height: 0.555 }, profile), {
    y: 0,
    height: 1066,
  });
  assert.equal(motionRegion({ top: 0, height: 0.1 }, profile), null);
  assert.equal(motionRegion(null, profile), null);
  const config = normalizeReelConfig({
    durationSec: 10,
    effect: "zoom_in",
    audio: null,
  });
  const args = (motionArea) =>
    buildRenderArgs({
      config,
      profile: "standard",
      stillPath: "still.jpg",
      audioPath: null,
      outPath: "out.mp4",
      motionArea,
    });
  const limited = args({ top: 0, height: 0.555 }).find((a) =>
    String(a).includes("zoompan"),
  );
  assert.match(limited, /split=2\[still\]\[area\]/);
  assert.match(limited, /crop=w=2160:h=2132:x=0:y=0/);
  assert.match(limited, /s=1080x1066/);
  assert.match(limited, /overlay=0:0/);
  const whole = args(null).find((a) => String(a).includes("zoompan"));
  assert.doesNotMatch(whole, /overlay|split/);
  // No zoom: the area changes nothing.
  const still = buildRenderArgs({
    config: normalizeReelConfig({
      durationSec: 10,
      effect: "none",
      audio: null,
    }),
    profile: "standard",
    stillPath: "s",
    audioPath: null,
    outPath: "o",
    motionArea: { top: 0, height: 0.5 },
  }).join(" ");
  assert.doesNotMatch(still, /zoompan|overlay/);
});
