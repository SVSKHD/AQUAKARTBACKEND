// Offline preview of the creative system v2 for eight sample topics: the
// creative direction (as Claude would return it), the GPT Image prompt for
// each frame, and the editorial layout rendered with PLACEHOLDER artwork, so
// the layout, text, logo placement and checks can be reviewed without any
// paid call (no Claude, no GPT Image, no Cloudinary, nothing published).
//
//   npm run creative:samples -- --out /tmp/creative --logo ./logo-white.png
//
// --logo: the white Aquakart logo file (PNG with transparency). Without it a
// plain stand-in shape is used and the sheet says so.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { buildArtPrompt } from "../content/creative/artPrompt.js";
import { normalizeDirection } from "../content/creative/direction.js";
import { renderEditorial } from "../content/creative/editorial.js";
import {
  COMPOSITIONS,
  EDITORIAL_FRAMES,
  productLooksFor,
} from "../content/creative/system.js";
import { judgeArtwork } from "../content/creative/visualCheck.js";

const arg = (name, fallback = null) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};

const look = (text) => productLooksFor(text)[0]?.look || text;

export const SAMPLES = [
  {
    id: "softener-electricity",
    topic: "Water softener electricity consumption",
    text: {
      eyebrow: "Water tip",
      headline: "Does a softener raise your power bill?",
      subline: "An automatic softener draws power mainly while it regenerates.",
    },
    direction: {
      message:
        "An automatic softener's only powered part is its control valve, and it uses very little",
      composition: "technical_spotlight",
      compositionReason: "The valve head is where the electricity goes",
      subjects: [
        {
          name: "automatic water softener",
          look: look("automatic softener"),
          catalogueId: null,
          role: "hero",
        },
      ],
      humanPresence: {
        needed: false,
        reason: "A product detail needs no person",
      },
      people: null,
      scene:
        "An automatic softener in a clean tiled utility room, low three-quarter angle, the valve head sharp, the vessel falling softly out of focus",
      lighting: "low-key light with a cool rim light on the valve head",
      background: "dark slate tiles and polished concrete",
      detail: {
        subject: "the control valve head",
        why: "it is the only powered part",
      },
      motion: "slow_zoom_in",
    },
    art: "softener",
  },
  {
    id: "auto-vs-manual",
    topic: "Automatic vs manual water softeners",
    text: {
      eyebrow: "Buying guide",
      headline: "Automatic or manual softener?",
      subline:
        "One regenerates by itself; the other waits for you to turn the valve.",
    },
    direction: {
      message:
        "The two softeners look alike; the valve on top is the difference",
      composition: "product_comparison",
      compositionReason: "Side by side shows the difference at a glance",
      subjects: [
        {
          name: "automatic water softener",
          look: look("automatic softener"),
          catalogueId: null,
          role: "hero",
        },
        {
          name: "manual water softener",
          look: look("manual softener"),
          catalogueId: null,
          role: "secondary",
        },
      ],
      humanPresence: { needed: false, reason: "A comparison needs no person" },
      people: null,
      scene:
        "Two softeners of the same size side by side on a polished concrete floor, eye-level camera, equal light on both",
      lighting: "soft even studio light from above with a gentle rim",
      background: "dark charcoal wall",
      detail: null,
      motion: "still",
    },
    art: "pair",
  },
  {
    id: "salt-maintenance",
    topic: "Water softener salt maintenance",
    text: {
      eyebrow: "Maintenance",
      headline: "When to top up softener salt",
      subline:
        "Keep the brine tank at least a quarter full for steady soft water.",
    },
    direction: {
      message: "Topping up the brine tank keeps the softener working",
      composition: "maintenance_education",
      compositionReason: "Showing the step teaches it",
      subjects: [
        {
          name: "brine tank",
          look: look("brine"),
          catalogueId: null,
          role: "hero",
        },
        {
          name: "water softener",
          look: look("softener"),
          catalogueId: null,
          role: "secondary",
        },
      ],
      humanPresence: {
        needed: true,
        reason: "Someone pours salt into the tank",
      },
      people:
        "a homeowner's hands pouring white salt pellets from a sack into the open brine tank",
      scene:
        "The open brine tank beside the softener in a utility area, camera above at 45 degrees looking into the tank",
      lighting: "soft daylight from a side window",
      background: "grey tiled floor and wall",
      detail: {
        subject: "the salt level inside the brine tank",
        why: "shows how full it should be",
      },
      motion: "slow_zoom_in",
    },
    art: "brine",
  },
  {
    id: "sand-filter-installation",
    topic: "Sand filter installation",
    text: {
      eyebrow: "Installation",
      headline: "A sand filter, fitted right",
      subline:
        "Neat pipes, a multiport valve and a gauge you can read at a glance.",
    },
    direction: {
      message:
        "A sand filter is installed before the storage tank with neat plumbing",
      composition: "installation_showcase",
      compositionReason: "The plumbing is the point of the topic",
      subjects: [
        {
          name: "sand filter",
          look: look("sand filter"),
          catalogueId: null,
          role: "hero",
        },
      ],
      humanPresence: {
        needed: false,
        reason: "The installation speaks for itself",
      },
      people: null,
      scene:
        "A sand filter on a terrace beside the overhead tank, joined by white PVC pipes and valves, three-quarter view",
      lighting: "early evening light with a warm edge",
      background: "dark terrace wall and concrete floor",
      detail: {
        subject: "the multiport valve and pressure gauge",
        why: "the parts staff check",
      },
      motion: "slow_zoom_out",
    },
    art: "filter",
  },
  {
    id: "iron-removal",
    topic: "Iron removal filters",
    text: {
      eyebrow: "Water problem",
      headline: "Orange stains? It's the iron.",
      subline:
        "An iron removal filter stops rust-coloured water before it reaches your taps.",
    },
    direction: {
      message:
        "Iron in borewell water stains fittings; an iron filter removes it",
      composition: "problem_solution",
      compositionReason: "The stain and the fix in one picture",
      subjects: [
        {
          name: "iron removal filter",
          look: look("iron filter"),
          catalogueId: null,
          role: "hero",
        },
        {
          name: "rust-stained fitting",
          look: "a white sink or tile with orange-brown iron stains",
          catalogueId: null,
          role: "secondary",
        },
      ],
      humanPresence: { needed: false, reason: "The stain shows the problem" },
      people: null,
      scene:
        "An iron filter installed in a utility area, a stained white wash basin soft in the foreground",
      lighting: "soft directional daylight",
      background: "dark tiled wall",
      detail: null,
      motion: "still",
    },
    art: "iron",
  },
  {
    id: "under-counter-ro",
    topic: "Under-counter RO purifiers",
    text: {
      eyebrow: "Kitchen",
      headline: "Pure water, hidden under the sink",
      subline:
        "An under-counter RO keeps the counter clear with a slim tap on top.",
    },
    direction: {
      message:
        "An under-counter RO hides in the cabinet; only the slim tap shows",
      composition: "product_showcase",
      compositionReason: "The installed unit is the product",
      subjects: [
        {
          name: "under-counter RO purifier",
          look: look("under-counter RO"),
          catalogueId: null,
          role: "hero",
        },
      ],
      humanPresence: { needed: false, reason: "No person needed" },
      people: null,
      scene:
        "The open kitchen cabinet under the sink showing the RO cartridges and tank, the slim chrome tap above on a dark stone counter",
      lighting: "warm cabinet light and soft kitchen daylight",
      background: "dark walnut cabinet and black granite",
      detail: {
        subject: "the filter cartridges",
        why: "show what does the work",
      },
      motion: "slow_zoom_in",
    },
    art: "ro",
  },
  {
    id: "hard-water-stains",
    topic: "Hard-water stains in bathrooms",
    text: {
      eyebrow: "Did you know?",
      headline: "Those white spots are hard water",
      subline:
        "Limescale builds up on taps and glass; a softener stops it at the source.",
    },
    direction: {
      message: "White limescale on bathroom fittings comes from hard water",
      composition: "problem_solution",
      compositionReason: "The stain is the problem people recognise",
      subjects: [
        {
          name: "hard-water stains",
          look: look("limescale"),
          catalogueId: null,
          role: "hero",
        },
        {
          name: "water softener",
          look: look("softener"),
          catalogueId: null,
          role: "secondary",
        },
      ],
      humanPresence: {
        needed: false,
        reason: "The stains speak for themselves",
      },
      people: null,
      scene:
        "A chrome shower mixer with white limescale crust, close and sharp; beyond the glass, a softener in the utility area",
      lighting: "cool soft bathroom light with a crisp highlight on the chrome",
      background: "dark grey stone tiles",
      detail: {
        subject: "the limescale crust on the tap",
        why: "the problem up close",
      },
      motion: "still",
    },
    art: "tap",
  },
  {
    id: "whole-house",
    topic: "Whole-house water treatment",
    text: {
      eyebrow: "Whole home",
      headline: "Every tap, treated at the source",
      subline:
        "A sand filter and a softener at the main line protect the whole house.",
    },
    direction: {
      message: "Treatment at the main line covers every tap in the house",
      composition: "installation_showcase",
      compositionReason: "Shows the complete system in place",
      subjects: [
        {
          name: "whole-house water treatment",
          look: look("whole house"),
          catalogueId: null,
          role: "hero",
        },
      ],
      humanPresence: {
        needed: true,
        reason: "A technician checks the finished system",
      },
      people:
        "a technician in a navy uniform checking the gauge, standing to the side of the equipment",
      scene:
        "Sand filter, softener and brine tank side by side near the sump, joined by white pipes, wide three-quarter view",
      lighting: "soft overcast daylight",
      background: "dark utility wall and clean concrete floor",
      detail: null,
      motion: "slow_zoom_out",
    },
    art: "row",
  },
];

// Placeholder artwork: simple shapes where the products go. Not a preview
// of GPT Image quality; it shows the layout around the products.
const vessel = (x, y, w, h, fill = "#1f5fb8") =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${w / 2}" fill="${fill}"/><rect x="${x + w * 0.15}" y="${y - h * 0.08}" width="${w * 0.7}" height="${h * 0.1}" rx="8" fill="#d8dde2"/>`;
const tank = (x, y, w, h) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#e8eef2"/><rect x="${x - 4}" y="${y - 10}" width="${w + 8}" height="14" rx="6" fill="#cfd8de"/>`;
const ARTS = {
  softener: (W, H) =>
    vessel(W * 0.38, H * 0.16, W * 0.2, H * 0.42) +
    tank(W * 0.62, H * 0.4, W * 0.15, H * 0.18),
  pair: (W, H) =>
    vessel(W * 0.24, H * 0.16, W * 0.18, H * 0.42) +
    vessel(W * 0.56, H * 0.16, W * 0.18, H * 0.42, "#3b4a5a"),
  brine: (W, H) =>
    tank(W * 0.3, H * 0.28, W * 0.34, H * 0.3) +
    vessel(W * 0.7, H * 0.14, W * 0.14, H * 0.44),
  filter: (W, H) =>
    vessel(W * 0.4, H * 0.16, W * 0.2, H * 0.42, "#2a3f8f") +
    `<rect x="${W * 0.1}" y="${H * 0.3}" width="${W * 0.3}" height="${H * 0.025}" fill="#f2f2f2"/><rect x="${W * 0.6}" y="${H * 0.3}" width="${W * 0.32}" height="${H * 0.025}" fill="#f2f2f2"/>`,
  iron: (W, H) =>
    vessel(W * 0.46, H * 0.14, W * 0.2, H * 0.42, "#2d3a46") +
    `<ellipse cx="${W * 0.22}" cy="${H * 0.52}" rx="${W * 0.16}" ry="${H * 0.05}" fill="#f4f1ec"/><ellipse cx="${W * 0.22}" cy="${H * 0.52}" rx="${W * 0.08}" ry="${H * 0.02}" fill="#b5652a"/>`,
  ro: (W, H) =>
    `<rect x="${W * 0.18}" y="${H * 0.24}" width="${W * 0.64}" height="${H * 0.34}" fill="#3a2a1f"/>` +
    [0, 1, 2]
      .map(
        (i) =>
          `<rect x="${W * (0.3 + i * 0.12)}" y="${H * 0.32}" width="${W * 0.07}" height="${H * 0.18}" rx="12" fill="#f3f5f7"/>`,
      )
      .join("") +
    `<rect x="${W * 0.48}" y="${H * 0.1}" width="${W * 0.02}" height="${H * 0.12}" fill="#c9cfd4"/>`,
  tap: (W, H) =>
    `<rect x="${W * 0.32}" y="${H * 0.2}" width="${W * 0.36}" height="${H * 0.08}" rx="30" fill="#c9cfd4"/><rect x="${W * 0.46}" y="${H * 0.28}" width="${W * 0.06}" height="${H * 0.18}" fill="#b8bec4"/><circle cx="${W * 0.5}" cy="${H * 0.24}" r="${W * 0.05}" fill="#f6f6f2"/>`,
  row: (W, H) =>
    vessel(W * 0.16, H * 0.18, W * 0.16, H * 0.4, "#2a3f8f") +
    vessel(W * 0.42, H * 0.18, W * 0.16, H * 0.4) +
    tank(W * 0.66, H * 0.38, W * 0.16, H * 0.2),
};

const placeholderArt = (kind, width, height) =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#34495c"/><stop offset="0.65" stop-color="#1b2836"/><stop offset="1" stop-color="#0b131a"/></linearGradient></defs>
<rect width="${width}" height="${height}" fill="url(#bg)"/>${ARTS[kind](width, height)}</svg>`),
  )
    .png()
    .toBuffer();

const standInLogo = () =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180"><circle cx="90" cy="90" r="70" fill="#ffffff"/><rect x="190" y="62" width="420" height="56" rx="8" fill="#ffffff"/></svg>`,
    ),
  )
    .png()
    .toBuffer();

// A product box and detail box like the visual check would return.
const BOXES = {
  softener: {
    productBox: { x: 0.36, y: 0.1, width: 0.43, height: 0.5 },
    detailBox: { x: 0.39, y: 0.11, width: 0.17, height: 0.12 },
  },
  brine: {
    productBox: { x: 0.28, y: 0.25, width: 0.58, height: 0.35 },
    detailBox: { x: 0.3, y: 0.27, width: 0.3, height: 0.2 },
  },
  filter: {
    productBox: { x: 0.38, y: 0.1, width: 0.24, height: 0.5 },
    detailBox: { x: 0.42, y: 0.11, width: 0.16, height: 0.12 },
  },
  ro: {
    productBox: { x: 0.18, y: 0.1, width: 0.64, height: 0.48 },
    detailBox: { x: 0.28, y: 0.3, width: 0.4, height: 0.24 },
  },
  tap: {
    productBox: { x: 0.3, y: 0.18, width: 0.4, height: 0.3 },
    detailBox: { x: 0.43, y: 0.18, width: 0.14, height: 0.12 },
  },
};

const main = async () => {
  const out = arg("out", "./creative-samples");
  const logoPath = arg("logo");
  await mkdir(out, { recursive: true });
  const logo = logoPath ? await readFile(logoPath) : await standInLogo();
  const report = [];
  const tiles = [];
  for (const sample of SAMPLES) {
    const direction = normalizeDirection(sample.direction);
    const boxes = BOXES[sample.art] || {};
    // As if the visual check passed with these boxes.
    const verdict = judgeArtwork(
      {
        relevant: true,
        productPresent: true,
        productAccuracy: "accurate",
        productProminence: "strong",
        peopleVisible: direction.humanPresence.needed,
        peopleObscureProduct: false,
        textOrLogoVisible: false,
        defects: false,
        brandFit: true,
        score: 8,
        problems: [],
        summary: sample.topic,
        productBox: boxes.productBox || null,
        detailBox: boxes.detailBox || null,
      },
      direction,
    );
    const entry = {
      id: sample.id,
      topic: sample.topic,
      composition: COMPOSITIONS[direction.composition].label,
      people: direction.humanPresence.needed,
      motion: direction.motion,
      looks: productLooksFor(sample.topic).map((l) => l.id),
      prompts: {},
      frames: {},
    };
    for (const frameId of ["square", "feed", "reel"]) {
      const frame = EDITORIAL_FRAMES[frameId];
      entry.prompts[frameId] = buildArtPrompt({ direction, frame });
      const [w, h] = frame.providerSize.split("x").map(Number);
      const rendered = await renderEditorial({
        art: await placeholderArt(sample.art, w, h),
        logo,
        ...sample.text,
        widthPercent: 18,
        clearSpaceRatio: 0.25,
        frame: frameId,
        detailBox: direction.detail ? verdict.detailBox : null,
        productBox: verdict.productBox,
        subjects: verdict.subjects.length ? verdict.subjects : null,
      });
      const file = path.join(out, `${sample.id}-${frameId}.jpg`);
      await writeFile(file, rendered.buffer);
      entry.frames[frameId] = {
        file,
        size: `${rendered.width}x${rendered.height}`,
        bytes: rendered.bytes,
        checks: rendered.checks,
      };
      if (frameId === "feed") tiles.push(rendered.buffer);
    }
    report.push(entry);
  }
  // Contact sheet of the 4:5 versions, 4 per row.
  const tileW = 360;
  const tileH = 450;
  const sheet = await Promise.all(
    tiles.map((b) => sharp(b).resize(tileW, tileH).toBuffer()),
  );
  await sharp({
    create: {
      width: tileW * 4 + 50,
      height: tileH * 2 + 30,
      channels: 3,
      background: "#9aa3ab",
    },
  })
    .composite(
      sheet.map((input, i) => ({
        input,
        left: 10 + (i % 4) * (tileW + 10),
        top: 10 + Math.floor(i / 4) * (tileH + 10),
      })),
    )
    .jpeg({ quality: 88 })
    .toFile(path.join(out, "sheet-feed.jpg"));
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(report, null, 2),
  );
  const failing = report.flatMap((r) =>
    Object.entries(r.frames)
      .filter(
        ([, f]) =>
          !(
            f.checks.logo.ok &&
            f.checks.contrast.ok &&
            f.checks.safeMargins.ok
          ),
      )
      .map(([frame]) => `${r.id}/${frame}`),
  );
  console.log(
    `${report.length} topics x 3 frames rendered to ${out}${logoPath ? "" : " (stand-in logo)"}; failing checks: ${failing.length ? failing.join(", ") : "none"}`,
  );
  if (failing.length) process.exitCode = 1;
};

if (import.meta.url === `file://${process.argv[1]}`) await main();
