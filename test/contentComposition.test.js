import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  COMPOSITION_VERSION,
  renderEditorial,
} from "../src/content/creative/editorial.js";
import {
  collectSubjects,
  estimateSubjects,
  overlayAt,
  placeArtwork,
} from "../src/content/creative/subjects.js";
import { EDITORIAL_FRAMES } from "../src/content/creative/system.js";
import { judgeArtwork } from "../src/content/creative/visualCheck.js";

// Composition v3: about three quarters of the canvas shows the photograph,
// the words and the real logo sit low, the fade starts late and short, and
// faces, pets and products are kept clear of its dark part. No network and
// no paid calls: every picture here is drawn locally.

const logoFile = () =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180">
  <rect x="0" y="20" width="140" height="140" rx="70" fill="#ffffff"/>
  <rect x="170" y="60" width="440" height="60" rx="8" fill="#ffffff"/>
</svg>`),
  )
    .png()
    .toBuffer();

// A grey picture with one bright "subject" block at the given fractions.
const artWith = (w, h, b, colour = "#f2c27a") =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <rect width="${w}" height="${h}" fill="#5a6670"/>
  <rect x="${b.x * w}" y="${b.y * h}" width="${b.width * w}" height="${b.height * h}" fill="${colour}"/>
  <circle cx="${(b.x + b.width / 2) * w}" cy="${(b.y + b.height / 2) * h}" r="${Math.min(b.width * w, b.height * h) / 4}" fill="#1b2a38"/>
</svg>`),
  )
    .jpeg()
    .toBuffer();

const TEXT = {
  eyebrow: "Water tip",
  headline: "Does a softener raise your power bill?",
  subline: "An automatic softener draws power mainly while it regenerates.",
};

const render = async (frame, art, extra = {}) =>
  renderEditorial({
    art,
    logo: await logoFile(),
    ...TEXT,
    widthPercent: 18,
    clearSpaceRatio: 0.25,
    frame,
    ...extra,
  });

test("the fade is zero above its start, smooth, and solid under the words", () => {
  const fade = {
    fadeStart: 700,
    fadeEnd: 880,
    textOpacity: 0.86,
    solidAt: 1050,
  };
  assert.equal(overlayAt(0, fade), 0);
  assert.equal(overlayAt(700, fade), 0);
  assert.ok(Math.abs(overlayAt(880, fade) - 0.86) < 1e-9);
  assert.equal(overlayAt(1050, fade), 1);
  assert.equal(overlayAt(1300, fade), 1);
  let last = 0;
  for (let y = 700; y <= 1050; y += 5) {
    const v = overlayAt(y, fade);
    assert.ok(v >= last - 1e-9, `rises at ${y}`);
    last = v;
  }
  // Gentle start (no hard edge where the photo begins to darken).
  assert.ok(overlayAt(718, fade) < 0.02);
});

test("subjects: the check's boxes plus the product box; bad boxes dropped", () => {
  const list = collectSubjects({
    subjects: [
      { kind: "face", x: 0.4, y: 0.2, width: 0.1, height: 0.1 },
      { kind: "robot", x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      { kind: "pet", x: 0.5, y: 0.5, width: 0.9, height: 0.9 },
      { kind: "person", x: Number.NaN, y: 0, width: 0.2, height: 0.2 },
    ],
    productBox: { x: 0.3, y: 0.4, width: 0.3, height: 0.3 },
  });
  assert.deepEqual(
    list.map((s) => s.kind),
    ["face", "other", "product"],
  );
  assert.deepEqual(collectSubjects({}), []);

  const verdict = judgeArtwork(
    {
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
      subjects: [
        { kind: "product", x: 0.2, y: 0.1, width: 0.5, height: 0.6 },
        { kind: "face", x: 0.9, y: 0.9, width: 0.5, height: 0.5 },
      ],
      summary: "A softener in a utility room",
    },
    { humanPresence: { needed: false } },
  );
  assert.equal(verdict.subjects.length, 1);
  // Verdicts from before composition v3 have no list.
  assert.deepEqual(
    judgeArtwork(
      {
        ...verdict,
        subjects: undefined,
        score: 8,
        relevant: true,
        productPresent: true,
        productAccuracy: "accurate",
        productProminence: "strong",
        brandFit: true,
      },
      { humanPresence: { needed: false } },
    ).subjects,
    [],
  );
});

test("without boxes the busy part of the picture is estimated locally", async () => {
  const art = await artWith(1024, 1536, {
    x: 0.3,
    y: 0.6,
    width: 0.4,
    height: 0.25,
  });
  const [found] = await estimateSubjects(art);
  assert.equal(found.kind, "salient");
  assert.ok(found.y > 0.4 && found.y < 0.7, `top ${found.y}`);
  assert.ok(found.y + found.height > 0.75);
});

test("placement lifts a low face out of the dark fade instead of covering it", () => {
  const frame = EDITORIAL_FRAMES.feed;
  const fade = {
    fadeStart: 790,
    fadeEnd: 966,
    textOpacity: 0.86,
    solidAt: 1100,
  };
  const face = { kind: "face", x: 0.4, y: 0.72, width: 0.16, height: 0.12 };
  const placed = placeArtwork({
    artWidth: 1024,
    artHeight: 1536,
    frame,
    fade,
    coverTo: fade.solidAt,
    subjects: [face],
  });
  const fate = placed.subjects[0];
  assert.equal(fate.cropped, 0);
  assert.ok(fate.covered < 0.05, `face covered ${fate.covered}`);
  const faceBottom = placed.y + (face.y + face.height) * placed.height;
  // At most in the ramp's faint first part, never under the dark part.
  assert.ok(faceBottom <= (fade.fadeStart + fade.fadeEnd) / 2, `${faceBottom}`);
  // With nothing to protect the old focus band is used, and it says so.
  const plain = placeArtwork({
    artWidth: 1024,
    artHeight: 1536,
    frame,
    fade,
    coverTo: fade.solidAt,
  });
  assert.equal(plain.estimated, true);
});

const COMPOSITIONS = [
  ["face high", { kind: "face", x: 0.38, y: 0.12, width: 0.22, height: 0.18 }],
  ["face low", { kind: "face", x: 0.36, y: 0.6, width: 0.22, height: 0.16 }],
  [
    "pet in the middle",
    { kind: "pet", x: 0.15, y: 0.3, width: 0.7, height: 0.4 },
  ],
  [
    "product at the bottom",
    { kind: "product", x: 0.3, y: 0.55, width: 0.4, height: 0.3 },
  ],
  [
    "off to the side",
    { kind: "product", x: 0.62, y: 0.35, width: 0.3, height: 0.3 },
  ],
];

test("composition v3 on different photographs: big photo, low words, logo in the headline row, safe margins", async () => {
  const limits = {
    // photoArea: share of the height above the words; clear: fully clear.
    feed: { photoArea: 0.72, clear: 0.55, emptyBelow: 0.05 },
    square: { photoArea: 0.65, clear: 0.5, emptyBelow: 0.06 },
    reel: { photoArea: 0.56, clear: 0.44, emptyBelow: 0.21 },
  };
  for (const [frameId, [w, h]] of [
    ["feed", [1024, 1536]],
    ["square", [1024, 1024]],
    ["reel", [1024, 1536]],
  ]) {
    const f = EDITORIAL_FRAMES[frameId];
    for (const [name, subject] of COMPOSITIONS) {
      const label = `${frameId} · ${name}`;
      const r = await render(frameId, await artWith(w, h, subject), {
        subjects: [subject],
        productBox: subject.kind === "product" ? subject : null,
      });
      const { layout, checks } = r;
      assert.equal(layout.composition, COMPOSITION_VERSION, label);
      assert.equal(layout.version, 2, label);
      assert.equal(checks.logo.ok, true, label);
      assert.equal(checks.contrast.ok, true, label);
      assert.equal(checks.safeMargins.ok, true, label);
      const m = layout.metrics;
      assert.ok(
        m.photoArea >= limits[frameId].photoArea,
        `${label} photo area ${m.photoArea}`,
      );
      assert.ok(
        m.photoClear >= limits[frameId].clear,
        `${label} clear to ${m.photoClear}`,
      );
      assert.ok(
        m.emptyBelow <= limits[frameId].emptyBelow,
        `${label} empty below ${m.emptyBelow}`,
      );
      // Short ramp, ending just above the words.
      assert.ok(layout.fade.end - layout.fade.start <= 0.14 * f.height, label);
      assert.ok(layout.fade.end <= layout.text[0].y, label);
      // The subject stays clear of the dark part.
      assert.equal(
        checks.subjects.clear,
        true,
        `${label}: ${checks.subjects.hidden}`,
      );
      if (subject.kind === "face")
        assert.ok(
          m.subjects[0].covered < 0.05,
          `${label} face ${m.subjects[0].covered}`,
        );
      // The logo shares the headline's row and stays inside the safe area.
      const head = layout.text.find((t) => t.id === "headline");
      const logo = layout.logo;
      assert.ok(
        logo.y < head.y + head.height && logo.y + logo.height > head.y,
        label,
      );
      assert.ok(logo.x >= head.x + head.width, label);
      assert.ok(logo.x + logo.width <= f.width * (1 - f.safe.right) + 1, label);
      // Reel/Story: words above the caption and reply bar, out of the
      // action buttons on the right.
      if (frameId === "reel")
        for (const box of [...layout.text, logo])
          assert.ok(
            box.y + box.height <= f.height * (1 - f.safe.bottom) + 1,
            label,
          );
    }
  }
});

test("pictures without boxes (older verdicts) still render, from the local estimate", async () => {
  const r = await render(
    "feed",
    await artWith(1024, 1536, { x: 0.25, y: 0.62, width: 0.5, height: 0.22 }),
  );
  assert.equal(r.layout.metrics.subjectsEstimated, false);
  assert.equal(r.layout.metrics.subjects[0].kind, "salient");
  assert.equal(r.checks.contrast.ok, true);
});
