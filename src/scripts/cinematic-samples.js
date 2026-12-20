// Offline preview of cinematic creatives V3 (composition v4) for the six
// test topics: the required subjects read from each title, the GPT Image
// prompt, the 4:5 feed, 1:1 square and 9:16 pictures, both slides of the
// Reel with their checks, and (with --video, where FFmpeg is installed) the
// animated slide Reel itself. No paid call: the artwork is an illustrated
// stand-in unless --art-dir has real photos named <topic>-1.jpg and
// <topic>-2.jpg (slide 2's picture). Nothing is stored or published.
//
//   npm run creative:cinematic -- --out /tmp/cinematic --logo ./logo-white.png --video
//
// --logo: the white Aquakart logo file (PNG with transparency). Without it a
// plain stand-in shape is used and the report says so.

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { buildArtPrompt } from "../content/creative/artPrompt.js";
import {
  CINEMATIC_FRAMES,
  renderCinematic,
} from "../content/creative/cinematic.js";
import { normalizeDirection } from "../content/creative/direction.js";
import {
  composeSlides,
  normalizeSlides,
  slideCheckRows,
  totalDuration,
} from "../content/creative/slides.js";
import { attachRequired } from "../content/creative/topics.js";
import { createReelRenderer } from "../social/reels/renderer.js";
import { standInArt } from "./lib/cinematicStandIns.js";

const arg = (name, fallback = null) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

export const CINEMATIC_SAMPLES = [
  {
    id: "cats",
    title: "Are water softeners safe around cats?",
    composition: "problem_solution",
    picture: {
      eyebrow: "Pets and hard water",
      headline: "Is softened water safe for cats?",
      subline: "For healthy cats, yes. Keep the salt tank closed.",
    },
    slides: {
      hook: {
        eyebrow: "Pets and hard water",
        headline: "Is softened water safe for your cat?",
        answer:
          "Yes. Softened water is safe for healthy cats to drink every day.",
      },
      value: {
        headline: "Three simple habits",
        points: [
          "Keep the brine tank lid closed",
          "Wash and refill the bowl daily",
          "Ask your vet if your cat is on a low-sodium diet",
        ],
      },
    },
  },
  {
    id: "resin",
    title: "How long does softener resin last?",
    composition: "technical_spotlight",
    picture: {
      eyebrow: "Softener care",
      headline: "How long does resin last?",
      subline: "Usually 8 to 10 years with regular regeneration.",
    },
    slides: {
      hook: {
        eyebrow: "Softener care",
        headline: "How long does softener resin last?",
        answer: "Usually 8 to 10 years, when it regenerates on schedule.",
      },
      value: {
        headline: "Make your resin last",
        points: [
          "Never let the salt run out",
          "Use an iron filter first if your water is rusty",
          "Book a check if soft water turns hard again",
        ],
      },
    },
  },
  {
    id: "tank",
    title: "Overhead tank scaling: why it happens and how to stop it",
    composition: "problem_solution",
    picture: {
      eyebrow: "Hard water",
      headline: "Why your overhead tank scales",
      subline: "Calcium and magnesium settle wherever water stands.",
    },
    slides: {
      hook: {
        eyebrow: "Hard water",
        headline: "Why does your overhead tank scale up?",
        answer:
          "Hard water leaves calcium and magnesium behind wherever it stands.",
      },
      value: {
        headline: "Stop it at the source",
        points: [
          "Soften the water before it reaches the tank",
          "Clean the tank inlet twice a year",
          "Test your water hardness first",
        ],
      },
    },
  },
  {
    id: "maint",
    title: "Automatic softener maintenance checklist",
    composition: "maintenance_education",
    picture: {
      eyebrow: "Maintenance",
      headline: "Your softener's monthly check",
      subline: "Five minutes keeps it working for years.",
    },
    slides: {
      hook: {
        eyebrow: "Maintenance",
        headline: "What does a softener need each month?",
        answer: "A salt top-up and a quick look at the valve: five minutes.",
      },
      value: {
        headline: "Your five-minute check",
        points: [
          "Top up salt below the brine tank's rim",
          "Check the valve display for errors",
          "Replace worn O-rings at the yearly service",
        ],
      },
    },
  },
  {
    id: "ro",
    title: "RO purifier maintenance: when to change the membrane",
    composition: "maintenance_education",
    picture: {
      eyebrow: "RO care",
      headline: "When to change the RO membrane",
      subline: "Pre-filters every 6 months; the membrane every 2 years.",
    },
    slides: {
      hook: {
        eyebrow: "RO care",
        headline: "When should the RO membrane be changed?",
        answer: "Usually every 2 years; the pre-filters every 6 months.",
      },
      value: {
        headline: "Signs it's time",
        points: [
          "Water flow slows down",
          "The taste changes",
          "The pre-filter turns brown",
        ],
      },
    },
  },
  {
    id: "festival",
    title: "Happy Diwali from Aquakart",
    composition: "seasonal_festival",
    picture: {
      eyebrow: "Diwali",
      headline: "Happy Diwali",
      subline: "Wishing your home light, joy and pure water.",
    },
    slides: {
      hook: {
        eyebrow: "Diwali",
        headline: "Happy Diwali from Aquakart",
        answer: "Wishing your family light, joy and pure water.",
      },
      value: {
        headline: "A bright, safe Diwali",
        points: [
          "Keep a bucket of water near the diyas",
          "Light them away from curtains",
        ],
      },
    },
  },
];

const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );

const standInLogo = () =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300">
  <circle cx="150" cy="150" r="120" fill="none" stroke="#fff" stroke-width="26"/>
  <path d="M90 230 L150 80 L210 230" fill="none" stroke="#fff" stroke-width="26"/>
</svg>`),
  )
    .png()
    .toBuffer();

const artFor = async (artDir, id, n) => {
  const own = artDir ? path.join(artDir, `${id}-${n}.jpg`) : null;
  if (own && (await exists(own)))
    return {
      buffer: await sharp(await readFile(own))
        .resize(1024, 1536, { fit: "cover" })
        .jpeg({ quality: 92 })
        .toBuffer(),
      subjects: null,
      source: own,
    };
  return { ...(await standInArt(`${id}-${n}`)), source: "stand-in" };
};

const main = async () => {
  const out = arg("out", "./cinematic-samples");
  const artDir = arg("art-dir");
  const logoFile = arg("logo");
  const video = flag("video");
  await mkdir(out, { recursive: true });
  const logo = logoFile ? await readFile(logoFile) : await standInLogo();
  const renderer = createReelRenderer();
  const report = [];
  const tiles = [];
  for (const sample of CINEMATIC_SAMPLES) {
    const direction = attachRequired(
      normalizeDirection({
        message: sample.slides.hook.answer,
        composition: sample.composition,
        compositionReason: "Sample",
        subjects: [
          {
            name: sample.title,
            look: "as described by the required subjects",
            catalogueId: null,
            role: "hero",
          },
        ],
        humanPresence: { needed: false, reason: "Not needed" },
        people: null,
        scene: `A premium editorial photograph about: ${sample.title}.`,
        lighting: "soft directional light",
        background: "calm, dark",
        detail: null,
        motion: "slow_zoom_in",
      }),
      { title: sample.title },
    );
    const [one, two] = [
      await artFor(artDir, sample.id, 1),
      await artFor(artDir, sample.id, 2),
    ];
    const entry = {
      id: sample.id,
      title: sample.title,
      required: direction.required?.map((r) => r.name) || [],
      art: [one.source, two.source],
      prompt: buildArtPrompt({ direction, frame: CINEMATIC_FRAMES.reel }),
      pictures: {},
      slides: null,
      video: null,
    };
    for (const frame of ["feed", "square", "reel"]) {
      const art =
        frame === "square"
          ? await sharp(one.buffer)
              .resize(1024, 1024, { fit: "cover", position: "top" })
              .toBuffer()
          : one.buffer;
      const rendered = await renderCinematic({
        art,
        logo,
        content: {
          eyebrow: sample.picture.eyebrow,
          headline: sample.picture.headline,
          lead: sample.picture.subline,
        },
        widthPercent: 16,
        frame,
        subjects:
          frame === "square"
            ? null
            : one.subjects?.length
              ? one.subjects
              : null,
      });
      const file = path.join(out, `${sample.id}-${frame}.jpg`);
      await writeFile(file, rendered.buffer);
      entry.pictures[frame] = {
        file,
        size: `${rendered.width}x${rendered.height}`,
        metrics: rendered.layout.metrics,
        failed: Object.entries(rendered.checks)
          .filter(([, c]) => c && typeof c === "object" && c.ok === false)
          .map(([k]) => k),
      };
    }
    const set = normalizeSlides({
      layout: "cinematic",
      transition: { type: "mask_reveal", durationSec: 0.8 },
      slides: [
        {
          ...sample.slides.hook,
          art: {
            url: "https://example.invalid/1.jpg",
            sha256: `${sample.id}-1`,
            source: "photo",
            check: { subjects: one.subjects || [] },
          },
          durationSec: 7,
          motion: "zoom_in",
        },
        {
          ...sample.slides.value,
          art: {
            url: "https://example.invalid/2.jpg",
            sha256: `${sample.id}-2`,
            source: "photo",
            check: { subjects: two.subjects || [] },
          },
          durationSec: 7,
          motion: "parallax",
        },
      ],
    });
    const composed = await composeSlides({
      slides: set.slides,
      arts: [one.buffer, two.buffer],
      logo,
      widthPercent: 16,
      layout: "cinematic",
    });
    const rows = slideCheckRows(composed);
    entry.slides = {
      durationSec: totalDuration(set.slides, set.transition),
      failed: rows.filter((r) => !r.ok).map((r) => r.detail),
      textShare: composed.map((c) => c.finished.checks.textShare.value),
      files: [],
    };
    for (const [i, c] of composed.entries()) {
      const file = path.join(out, `${sample.id}-slide${i + 1}.jpg`);
      await writeFile(file, c.finished.buffer);
      entry.slides.files.push(file);
      tiles.push(c.finished.buffer);
    }
    if (video) {
      const started = Date.now();
      const { buffer, summary } = await renderer.renderCinematicSlides({
        slides: set.slides.map((slide, i) => {
          const l = composed[i].layers;
          return {
            back: l.back,
            card: l.card,
            deco: l.deco,
            watermark: l.watermark.layer,
            textParts: l.textParts.map((p) => p.layer),
            durationSec: slide.durationSec,
            motion: slide.motion,
          };
        }),
        brand: composed[0].layers.brand,
        transition: set.transition,
        audio: null,
        config: { silentTrack: "aac", audio: null, fadeVideo: false },
        profile: "standard",
        comment: `aquakart-sample:${sample.id}`,
      });
      const file = path.join(out, `${sample.id}-reel.mp4`);
      await writeFile(file, buffer);
      entry.video = {
        file,
        seconds: (Date.now() - started) / 1000,
        summary,
      };
    }
    report.push(entry);
    console.log(
      `${sample.id}: required ${entry.required.join(" + ") || "(none)"}; slide text ${entry.slides.textShare.map((v) => `${(v * 100).toFixed(1)}%`).join(", ")}; failed ${[...Object.values(entry.pictures).flatMap((p) => p.failed), ...entry.slides.failed].join(", ") || "none"}`,
    );
  }
  // Contact sheet: slide 1 and 2 of every topic, 6 per row.
  const tileW = 270;
  const tileH = 480;
  const small = await Promise.all(
    tiles.map((b) => sharp(b).resize(tileW, tileH).toBuffer()),
  );
  const cols = 6;
  const rows = Math.ceil(small.length / cols);
  await sharp({
    create: {
      width: cols * (tileW + 10) + 10,
      height: rows * (tileH + 10) + 10,
      channels: 3,
      background: "#9aa3ab",
    },
  })
    .composite(
      small.map((input, i) => ({
        input,
        left: 10 + (i % cols) * (tileW + 10),
        top: 10 + Math.floor(i / cols) * (tileH + 10),
      })),
    )
    .jpeg({ quality: 88 })
    .toFile(path.join(out, "contact-slides.jpg"));
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(
      { logo: logoFile || "stand-in shape", artDir: artDir || null, report },
      null,
      2,
    ),
  );
  console.log(`Wrote ${report.length} topics to ${out}`);
};

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
