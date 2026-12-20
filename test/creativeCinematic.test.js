import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { buildArtPrompt } from "../src/content/creative/artPrompt.js";
import {
  CINEMATIC_FRAMES,
  MAX_TEXT_SHARE,
  WATERMARK_OPACITY,
  composeCinematicLayers,
  coverCrop,
  finishCinematic,
  layoutOf,
  renderCinematic,
  watermarkLayer,
} from "../src/content/creative/cinematic.js";
import {
  buildDirectionBlock,
  normalizeDirection,
} from "../src/content/creative/direction.js";
import {
  cinematicContent,
  cinematicSetProblems,
  composeSlides,
  normalizeSlides,
  slideCheckRows,
  slidesDigest,
} from "../src/content/creative/slides.js";
import {
  attachRequired,
  missingFromDirection,
  requiredSubjects,
} from "../src/content/creative/topics.js";
import {
  buildArtworkCheckPrompt,
  judgeArtwork,
} from "../src/content/creative/visualCheck.js";
import {
  CINEMATIC_XFADE,
  buildCinematicSlideshowArgs,
} from "../src/social/reels/ffmpeg.js";

// Cinematic creatives (composition v4): topic subjects, the 85:15 layout,
// the info row, the 10 % watermark, slide content and the FFmpeg graph.
// No paid call, nothing stored or published.

const art = (width = 1024, height = 1536) =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7a8fa3"/><stop offset="1" stop-color="#2b3a48"/></linearGradient></defs>
  <rect width="${width}" height="${height}" fill="url(#g)"/>
  <rect x="${width * 0.36}" y="${height * 0.12}" width="${width * 0.24}" height="${height * 0.42}" rx="${width * 0.1}" fill="#1f5fb8"/>
  <circle cx="${width * 0.48}" cy="${height * 0.1}" r="${width * 0.06}" fill="#d9e2ea"/>
</svg>`),
  )
    .png()
    .toBuffer();

const logo = () =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300">
  <circle cx="150" cy="150" r="120" fill="none" stroke="#ffffff" stroke-width="26"/>
  <path d="M90 230 L150 80 L210 230" fill="none" stroke="#ffffff" stroke-width="26"/>
</svg>`),
  )
    .png()
    .toBuffer();

const TOPICS = {
  "Are water softeners safe around cats?": [
    "water softener",
    "domestic cat",
    "pet drinking bowl",
  ],
  "How long does softener resin last?": [
    "water softener",
    "ion-exchange resin beads",
  ],
  "Overhead tank scaling: why it happens and how to stop it": [
    "overhead water tank",
    "white mineral scale deposits",
  ],
  "Automatic softener maintenance checklist": [
    "automatic water softener",
    "maintenance parts",
  ],
  "RO purifier maintenance: when to change the membrane": [
    "wall-mounted RO purifier",
    "RO membrane and cartridges",
  ],
  "Happy Diwali from Aquakart": ["festival elements"],
  "How much electricity does an automatic water softener use?": [
    "automatic water softener",
    "electronic control valve",
  ],
};

test("topic subjects: each test topic gets the things its picture must show", () => {
  for (const [title, expected] of Object.entries(TOPICS))
    assert.deepEqual(
      requiredSubjects({ title }).map((s) => s.name),
      expected,
      title,
    );
  // Sand filter maintenance: the filter and its media.
  assert.deepEqual(
    requiredSubjects({ title: "Sand filter maintenance schedule" }).map(
      (s) => s.name,
    ),
    ["sand filter", "maintenance parts", "filter media layers"],
  );
});

test("topic subjects: an animal never comes from a passing mention in the article", () => {
  const subjects = requiredSubjects({
    title: "How long does softener resin last?",
    excerpt: "Even your cat will notice softer water.",
  });
  assert.ok(!subjects.some((s) => s.kind === "animal"));
  // But the article can add a subject when the title says nothing specific.
  const general = requiredSubjects({
    title: "A guide for new homes",
    excerpt: "Overhead tank scaling is the first sign.",
  });
  assert.ok(general.some((s) => s.name === "overhead water tank"));
});

test("direction prompt lists the required subjects; the art prompt and the check enforce them", () => {
  const block = buildDirectionBlock({
    title: "Are water softeners safe around cats?",
  });
  assert.match(block, /Required visual subjects/);
  assert.match(block, /domestic cat/);
  assert.match(block, /must add information/);
  const resin = buildDirectionBlock({ title: "Softener resin lifespan" });
  assert.match(resin, /No animals in this picture/);

  const direction = attachRequired(
    normalizeDirection({
      message: "Resin wears out slowly; it lasts years with care",
      composition: "technical_spotlight",
      compositionReason: "The resin is the point",
      subjects: [
        {
          name: "water softener",
          look: "a tall FRP vessel with a control valve on top",
          catalogueId: null,
          role: "hero",
        },
      ],
      humanPresence: { needed: false, reason: "No person needed" },
      people: null,
      scene:
        "A softener in a tiled utility room, resin beads spilling from a scoop in the foreground.",
      lighting: "soft daylight",
      background: "dark slate wall",
      detail: null,
      motion: "still",
    }),
    { title: "How long does softener resin last?" },
  );
  assert.deepEqual(
    direction.required.map((r) => r.name),
    ["water softener", "ion-exchange resin beads"],
  );
  // A stored direction keeps its required subjects.
  assert.equal(normalizeDirection(direction).required.length, 2);
  assert.deepEqual(missingFromDirection(direction.required, direction), []);
  const prompt = buildArtPrompt({ direction, frame: CINEMATIC_FRAMES.reel });
  assert.match(prompt, /MUST CLEARLY SHOW/);
  assert.match(prompt, /resin beads/);
  assert.match(prompt, /No animals or pets/);
  assert.match(
    buildArtworkCheckPrompt({ topic: "t", direction }),
    /"ion-exchange resin beads"/,
  );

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
    productBox: null,
    detailBox: null,
    subjects: [],
    summary: "A softener with resin beads",
  };
  const ok = judgeArtwork(
    {
      ...PASS,
      required: [
        { name: "water softener", present: true },
        { name: "ion-exchange resin beads", present: true },
      ],
    },
    direction,
  );
  assert.equal(ok.passed, true);
  const missing = judgeArtwork(
    {
      ...PASS,
      required: [
        { name: "water softener", present: true },
        { name: "ion-exchange resin beads", present: false },
      ],
    },
    direction,
  );
  assert.equal(missing.passed, false);
  assert.ok(
    missing.failures.includes(
      "the picture doesn't show ion-exchange resin beads",
    ),
  );
  // Older verdicts (no list) are judged as before.
  assert.equal(judgeArtwork(PASS, direction).passed, true);
});

test("cinematic picture: 85:15, info row, 10 % watermark, original logo, rounded card in every frame", async () => {
  const [picture, mark] = await Promise.all([art(), logo()]);
  for (const frame of ["reel", "feed", "square"]) {
    const rendered = await renderCinematic({
      art: frame === "square" ? await art(1024, 1024) : picture,
      logo: mark,
      content: {
        eyebrow: "Water tip",
        headline: "How long does softener resin last?",
        lead: "Usually 8-10 years with regular regeneration.",
      },
      widthPercent: 16,
      frame,
    });
    const f = CINEMATIC_FRAMES[frame];
    assert.equal(rendered.width, f.width, frame);
    assert.equal(rendered.height, f.height, frame);
    const { checks, layout } = rendered;
    for (const key of [
      "logo",
      "contrast",
      "safeMargins",
      "textShare",
      "visualShare",
      "watermark",
      "domain",
      "corners",
    ])
      assert.equal(checks[key].ok, true, `${frame} ${key}`);
    assert.ok(checks.textShare.value <= MAX_TEXT_SHARE);
    assert.ok(layout.metrics.cardShare >= 0.85, frame);
    assert.equal(
      Math.abs(checks.watermark.opacity - WATERMARK_OPACITY) <= 0.005,
      true,
    );
    assert.equal(layout.style, "cinematic");
    assert.equal(layout.composition, 4);
    // Info row: headline LEFT, domain CENTRE, logo RIGHT, one row.
    const headline = layout.text.find((t) => t.id === "headline");
    assert.ok(headline.x + headline.width < layout.domain.x, frame);
    assert.ok(layout.domain.x + layout.domain.width < layout.logo.x, frame);
    assert.ok(
      Math.abs(
        layout.domain.y +
          layout.domain.height / 2 -
          (layout.logo.y + layout.logo.height / 2),
      ) <= 2,
      frame,
    );
    // Headline and logo share the row's baseline.
    assert.equal(
      headline.y + headline.height,
      layout.logo.y + layout.logo.height,
      frame,
    );
  }
});

test("watermark: the logo file at exactly 10 % alpha, centred, separate from the logo", async () => {
  const mark = await logo();
  const wm = await watermarkLayer({ logo: mark, frame: CINEMATIC_FRAMES.reel });
  const { data, info } = await sharp(wm.layer)
    .raw()
    .toBuffer({ resolveWithObject: true });
  let max = 0;
  for (let i = 3; i < data.length; i += 4) max = Math.max(max, data[i]);
  assert.equal(max, Math.round(255 * WATERMARK_OPACITY));
  assert.equal(info.width, 1080);
  assert.ok(Math.abs(wm.box.x + wm.box.width / 2 - 540) <= 1);
  assert.ok(Math.abs(wm.opacity - 0.1) <= 0.005);
});

test("too much text is refused (split it across slides), never shrunk below the minimum", async () => {
  await assert.rejects(
    renderCinematic({
      art: await art(),
      logo: await logo(),
      content: {
        headline: "A headline",
        lead: "x ".repeat(400),
        points: ["y ".repeat(60), "z ".repeat(60), "w ".repeat(60)],
      },
      frame: "square",
    }),
    (error) => error.code === "TEXT_OVERFLOW",
  );
});

test("cover crop keeps the subjects above the text", () => {
  const card = { x: 36, y: 36, width: 1008, height: 1848 };
  const crop = coverCrop({
    artWidth: 1024,
    artHeight: 1536,
    card,
    subjects: [{ kind: "product", x: 0.6, y: 0.45, width: 0.3, height: 0.25 }],
    textTop: 1300,
  });
  const bottom = card.y + 0.7 * crop.height - crop.offsetY;
  assert.ok(bottom <= 1300, `subject bottom ${bottom}`);
  // It had to zoom in a little to lift the low subject.
  assert.ok(crop.zoom > 1 && crop.zoom <= 1.35);
  assert.ok(crop.offsetX >= 0 && crop.offsetX + card.width <= crop.width);
});

const SET = (layout = "cinematic", second = {}) =>
  normalizeSlides({
    layout,
    transition: { type: "mask_reveal", durationSec: 0.8 },
    slides: [
      {
        eyebrow: "Pets",
        headline: "Are softeners safe around cats?",
        answer: "Yes: softened water is safe for healthy cats to drink.",
        art: { url: "https://x/1.jpg", sha256: "a1", source: "photo" },
      },
      {
        headline: "What to keep in mind",
        points: ["Keep the brine tank lid closed", "Wash the bowl every day"],
        art: { url: "https://x/2.jpg", sha256: "a2", source: "photo" },
        ...second,
      },
    ],
  });

test("cinematic slides: slide 1 is the hook, slide 2 answers it with the takeaways", async () => {
  const set = SET();
  assert.equal(set.layout, "cinematic");
  assert.deepEqual(cinematicContent(set.slides, 0), {
    eyebrow: "Pets",
    headline: "Are softeners safe around cats?",
  });
  assert.equal(cinematicContent(set.slides, 1).lead, set.slides[0].answer);
  assert.equal(cinematicContent(set.slides, 1).points.length, 2);
  // Older sets stay editorial and keep their config hash.
  const older = normalizeSlides({
    slides: SET().slides,
    transition: SET().transition,
  });
  assert.equal(older.layout, "editorial");
  assert.equal(slidesDigest(older).layout, undefined);
  assert.equal(slidesDigest(set).layout, "cinematic");

  const composed = await composeSlides({
    slides: set.slides,
    arts: [await art(), await art()],
    logo: await logo(),
    widthPercent: 16,
    layout: "cinematic",
  });
  const rows = slideCheckRows(composed);
  assert.ok(
    rows.every((r) => r.ok),
    JSON.stringify(rows.filter((r) => !r.ok)),
  );
  for (const id of [
    "slide_1_watermark",
    "slide_2_text_share",
    "slide_2_domain",
  ])
    assert.ok(
      rows.some((r) => r.id === id),
      id,
    );
  // Slide 1: only the info row (no body); slide 2: lead + points + row.
  assert.deepEqual(
    composed[0].layers.textParts.map((p) => p.id),
    ["row"],
  );
  assert.deepEqual(
    composed[1].layers.textParts.map((p) => p.id),
    ["row", "body0", "body1", "body2"],
  );
  // The logo, domain and watermark sit in the same place on every slide.
  assert.deepEqual(composed[0].layers.logo.box, composed[1].layers.logo.box);
  assert.deepEqual(
    composed[0].layers.domain.box,
    composed[1].layers.domain.box,
  );
  assert.deepEqual(
    composed[0].layers.watermark.box,
    composed[1].layers.watermark.box,
  );
});

test("cinematic set problems: slide 2 may not repeat slide 1", () => {
  assert.deepEqual(cinematicSetProblems(SET().slides), []);
  assert.match(
    cinematicSetProblems(
      SET("cinematic", {
        art: { url: "https://x/1.jpg", sha256: "a1", source: "photo" },
      }).slides,
    ).join(),
    /repeats slide 1's picture/,
  );
  assert.match(
    cinematicSetProblems(
      SET("cinematic", {
        art: { url: "https://x/3.jpg", sha256: "a3", source: "reuse" },
      }).slides,
    ).join(),
    /wider crop/,
  );
});

test("layout setting: cinematic unless editorial is chosen", () => {
  assert.equal(layoutOf({}), "cinematic");
  assert.equal(
    layoutOf({ social: { creative: { layout: "editorial" } } }),
    "editorial",
  );
});

test("FFmpeg: layered parallax, eased zoom in a rounded card, staggered text, mask transition, stationary brand on top", () => {
  const slide = (i, motion) => ({
    backPath: `/t/back-${i}.jpg`,
    cardPath: `/t/card-${i}.jpg`,
    maskPath: `/t/mask-${i}.png`,
    decoPath: `/t/deco-${i}.png`,
    watermarkPath: `/t/mark-${i}.png`,
    parts: i
      ? [`/t/a-${i}.png`, `/t/b-${i}.png`, `/t/row-${i}.png`]
      : [`/t/row-${i}.png`],
    card: { x: 36, y: 36, width: 1008, height: 1848 },
    durationSec: 7,
    motion,
  });
  const args = buildCinematicSlideshowArgs({
    slides: [slide(0, "zoom_in"), slide(1, "parallax")],
    brandPath: "/t/brand.png",
    transition: { type: "mask_reveal", durationSec: 0.8 },
    config: { silentTrack: "aac", audio: null, fadeVideo: false },
    profile: "standard",
    audioPath: null,
    outPath: "/t/out.mp4",
    comment: "c",
  });
  assert.ok(Array.isArray(args) && args.every((a) => typeof a === "string"));
  const graph = args[args.indexOf("-filter_complex") + 1];
  // Back and card move (eased with cos), the card through its rounded mask.
  assert.match(graph, /zoompan=z='1\.06\+0\.03\*\(0\.5-0\.5\*cos\(PI\*on/);
  assert.match(graph, /alphamerge/);
  assert.equal((graph.match(/alphamerge/g) || []).length, 2);
  // Text parts fade in one after another with an ease-out rise.
  assert.match(graph, /fade=t=in:st=0\.500:d=0\.600:alpha=1\[t0_0\]/);
  assert.match(graph, /fade=t=in:st=0\.950:d=0\.600:alpha=1\[t1_0\]/);
  assert.match(graph, /fade=t=in:st=1\.230:d=0\.600:alpha=1\[t1_1\]/);
  assert.match(graph, /pow\(1-clip/);
  // Mask transition between slides, then the brand layer last, unmoved.
  assert.match(
    graph,
    /xfade=transition=circleopen:duration=0\.800:offset=6\.200/,
  );
  const brandInput = args.filter((a) => a === "-i").length - 2; // brand, then silent audio
  assert.match(
    graph,
    new RegExp(`\\[x1\\]\\[${brandInput}:v\\]overlay=0:0:shortest=1`),
  );
  assert.equal(CINEMATIC_XFADE.wipe_up, "smoothup");
  // The watermark is under the text on each slide (overlaid before them).
  const markAt = graph.indexOf("[w0]");
  assert.ok(markAt > 0 && markAt < graph.indexOf("[t0_0]"));
});

test("finishCinematic measures the composited background, not the empty layer", async () => {
  const layers = await composeCinematicLayers({
    art: await art(),
    logo: await logo(),
    content: { headline: "Overhead tank scaling" },
    frame: "reel",
  });
  const finished = await finishCinematic(layers);
  const headline = finished.checks.contrast.items.find(
    (c) => c.id === "headline",
  );
  assert.ok(headline.ratio >= 4.5);
});
