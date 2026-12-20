import sharp from "sharp";

// Illustrated STAND-IN artwork for the offline cinematic samples (no GPT
// Image call). Each scene draws the topic's required subjects so the
// layout, the subject-aware crop, the info row, the watermark and the Reel
// motion can be reviewed; production artwork is a checked GPT Image photo.
// Every scene is 1024x1536 (the provider's portrait size) and comes with
// the subject boxes the visual check would return (fractions).

const W = 1024;
const H = 1536;

const room = (
  wall = ["#5b6670", "#2a323a"],
  floor = ["#3a3f44", "#15191d"],
) => `
  <defs>
    <linearGradient id="wall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${wall[0]}"/><stop offset="1" stop-color="${wall[1]}"/></linearGradient>
    <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${floor[0]}"/><stop offset="1" stop-color="${floor[1]}"/></linearGradient>
    <radialGradient id="light" cx="0.55" cy="0.25" r="0.6"><stop offset="0" stop-color="#ffffff" stop-opacity="0.28"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/></radialGradient>
    <linearGradient id="frp" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#123f86"/><stop offset="0.45" stop-color="#2f6fd0"/><stop offset="1" stop-color="#0d2f66"/></linearGradient>
    <linearGradient id="white" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#c9d1d8"/><stop offset="0.5" stop-color="#f4f7f9"/><stop offset="1" stop-color="#aeb8c1"/></linearGradient>
    <linearGradient id="black" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#0c0f12"/><stop offset="0.5" stop-color="#3a4249"/><stop offset="1" stop-color="#0c0f12"/></linearGradient>
    <radialGradient id="bead" cx="0.35" cy="0.3" r="0.7"><stop offset="0" stop-color="#ffe6a3"/><stop offset="0.45" stop-color="#e0a030"/><stop offset="1" stop-color="#7a4b0e"/></radialGradient>
    <radialGradient id="flame" cx="0.5" cy="0.7" r="0.6"><stop offset="0" stop-color="#fff4c2"/><stop offset="0.5" stop-color="#ffb02e"/><stop offset="1" stop-color="#ff6a00" stop-opacity="0"/></radialGradient>
    <filter id="blur"><feGaussianBlur stdDeviation="18"/></filter>
    <filter id="soft"><feGaussianBlur stdDeviation="3"/></filter>
  </defs>
  <rect width="${W}" height="${H * 0.64}" fill="url(#wall)"/>
  <rect y="${H * 0.64}" width="${W}" height="${H * 0.36}" fill="url(#floor)"/>
  <rect width="${W}" height="${H}" fill="url(#light)"/>`;

const shadow = (cx, cy, rx, ry = 22) =>
  `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="#000" opacity="0.55" filter="url(#blur)"/>`;

const softener = (x, y, s = 1) => `
  <g transform="translate(${x} ${y}) scale(${s})">
    ${shadow(150, 860, 230)}
    <rect x="70" y="150" width="170" height="700" rx="80" fill="url(#frp)"/>
    <rect x="95" y="40" width="120" height="130" rx="22" fill="url(#black)"/>
    <rect x="120" y="70" width="70" height="40" rx="6" fill="#0b2233"/>
    <rect x="126" y="78" width="58" height="24" rx="4" fill="#22c3e6" opacity="0.85"/>
    <circle cx="130" cy="135" r="7" fill="#7fe3f5"/><circle cx="155" cy="135" r="7" fill="#556"/><circle cx="180" cy="135" r="7" fill="#556"/>
    <rect x="260" y="470" width="230" height="380" rx="26" fill="url(#white)"/>
    <rect x="252" y="452" width="246" height="34" rx="12" fill="#dfe5ea"/>
    <path d="M215 110 C 300 110 320 200 360 452" stroke="#e8eef2" stroke-width="12" fill="none"/>
  </g>`;

const cat = (x, y, s = 1) => `
  <g transform="translate(${x} ${y}) scale(${s})">
    ${shadow(120, 330, 150, 18)}
    <path d="M40 330 C 10 230 40 150 110 140 C 190 135 220 230 200 330 Z" fill="#c98b4a"/>
    <path d="M190 320 C 260 320 290 260 255 220" stroke="#b5783c" stroke-width="26" fill="none" stroke-linecap="round"/>
    <circle cx="105" cy="110" r="72" fill="#d39552"/>
    <path d="M45 70 L 55 0 L 100 45 Z" fill="#d39552"/><path d="M165 70 L 160 0 L 115 45 Z" fill="#d39552"/>
    <ellipse cx="80" cy="105" rx="10" ry="14" fill="#2b3a1e"/><ellipse cx="132" cy="105" rx="10" ry="14" fill="#2b3a1e"/>
    <path d="M100 130 L 106 138 L 112 130 Z" fill="#7a3d2a"/>
    <path d="M60 140 L 10 132 M60 148 L 12 154 M150 140 L 200 132 M150 148 L 198 154" stroke="#f3e2c9" stroke-width="3"/>
  </g>`;

const bowl = (x, y, s = 1) => `
  <g transform="translate(${x} ${y}) scale(${s})">
    ${shadow(110, 92, 130, 16)}
    <path d="M0 30 L 220 30 L 190 95 L 30 95 Z" fill="url(#white)"/>
    <ellipse cx="110" cy="30" rx="110" ry="24" fill="#d7dee4"/>
    <ellipse cx="110" cy="34" rx="92" ry="17" fill="#6fc6e8"/>
    <ellipse cx="90" cy="30" rx="30" ry="5" fill="#ffffff" opacity="0.6"/>
  </g>`;

const beads = (cx, cy, r, n, seed = 1) => {
  let out = "";
  let a = seed;
  for (let i = 0; i < n; i += 1) {
    a = (a * 9301 + 49297) % 233280;
    const t = a / 233280;
    a = (a * 9301 + 49297) % 233280;
    const u = a / 233280;
    const rr = r * Math.sqrt(t);
    const ang = u * Math.PI * 2;
    const size = 9 + ((i * 7) % 9);
    out += `<circle cx="${(cx + rr * Math.cos(ang)).toFixed(1)}" cy="${(cy + rr * Math.sin(ang) * 0.55).toFixed(1)}" r="${size}" fill="url(#bead)"/>`;
  }
  return out;
};

const tank = (x, y, s = 1) => `
  <g transform="translate(${x} ${y}) scale(${s})">
    ${shadow(200, 520, 260, 26)}
    <rect x="20" y="80" width="360" height="440" rx="40" fill="url(#black)"/>
    <ellipse cx="200" cy="80" rx="180" ry="40" fill="#2a3036"/>
    <rect x="160" y="20" width="80" height="50" rx="12" fill="#1c2126"/>
    <path d="M380 200 L 470 200" stroke="#e8eef2" stroke-width="26"/>
    <path d="M380 470 L 450 470 L 450 560" stroke="#e8eef2" stroke-width="26" fill="none"/>
    <g fill="#f1efe6" opacity="0.92"><circle cx="388" cy="196" r="16"/><circle cx="398" cy="214" r="11"/><circle cx="376" cy="214" r="9"/><circle cx="394" cy="180" r="8"/></g>
  </g>`;

const scaleCrust = (cx, cy, r) => {
  let out = "";
  for (let i = 0; i < 70; i += 1) {
    const ang = (i * 137.5 * Math.PI) / 180;
    const rr = r * Math.sqrt(i / 70);
    out += `<circle cx="${(cx + rr * Math.cos(ang)).toFixed(1)}" cy="${(cy + rr * Math.sin(ang)).toFixed(1)}" r="${(10 + (i % 5) * 4).toFixed(0)}" fill="${i % 3 ? "#efeadf" : "#d9d3c4"}"/>`;
  }
  return out;
};

const wrench = (x, y) =>
  `<g transform="translate(${x} ${y}) rotate(-20)"><rect x="0" y="0" width="300" height="34" rx="16" fill="#9aa6b2"/><circle cx="300" cy="17" r="44" fill="#9aa6b2"/><circle cx="318" cy="17" r="22" fill="#2a323a"/></g>`;
const oring = (x, y, r) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="#111" stroke-width="10"/>`;

const roUnit = (x, y, open = false) => `
  <g transform="translate(${x} ${y})">
    <rect x="0" y="0" width="420" height="640" rx="28" fill="url(#white)"/>
    <rect x="30" y="40" width="360" height="90" rx="14" fill="#1b4f8a"/>
    ${
      open
        ? `<rect x="30" y="160" width="360" height="440" rx="14" fill="#1a1f24"/>
    <rect x="60" y="190" width="70" height="380" rx="30" fill="#f2f2ee"/>
    <rect x="150" y="190" width="70" height="380" rx="30" fill="#a7743a"/>
    <rect x="240" y="190" width="120" height="380" rx="40" fill="#dfe7ee"/>`
        : `<rect x="30" y="160" width="360" height="440" rx="14" fill="#eef2f5"/>`
    }
  </g>`;

const diya = (x, y, s = 1) => `
  <g transform="translate(${x} ${y}) scale(${s})">
    <ellipse cx="60" cy="40" rx="80" ry="60" fill="url(#flame)"/>
    <path d="M60 0 C 40 30 50 55 60 60 C 70 55 80 30 60 0 Z" fill="#ffd36b"/>
    <path d="M0 70 C 20 110 100 110 120 70 Z" fill="#b5541e"/>
    <path d="M0 70 L 120 70" stroke="#7a3412" stroke-width="6"/>
  </g>`;

const rangoli = (cx, cy, r) => {
  const colours = ["#e63946", "#f4a261", "#2a9d8f", "#e9c46a", "#7b2cbf"];
  let out = "";
  for (let ring = 5; ring >= 1; ring -= 1)
    out += `<ellipse cx="${cx}" cy="${cy}" rx="${(r * ring) / 5}" ry="${(r * ring) / 5 / 3}" fill="${colours[ring - 1]}" opacity="0.9"/>`;
  return out;
};

const svg = (body) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${body}</svg>`,
  );

// scene id → { body, subjects } (subject boxes as the check would return).
const SCENES = {
  "cats-1": {
    body: `${room()}${softener(90, 120, 0.95)}${cat(560, 560, 1.15)}${bowl(600, 930, 1.1)}`,
    subjects: [
      { kind: "product", x: 0.1, y: 0.08, width: 0.46, height: 0.55 },
      { kind: "pet", x: 0.54, y: 0.36, width: 0.3, height: 0.27 },
      { kind: "face", x: 0.6, y: 0.37, width: 0.15, height: 0.11 },
      { kind: "other", x: 0.58, y: 0.61, width: 0.24, height: 0.08 },
    ],
  },
  "cats-2": {
    body: `${room(["#46525c", "#1f262c"])}${bowl(170, 820, 3)}${cat(380, 180, 1.6)}`,
    subjects: [
      { kind: "pet", x: 0.36, y: 0.11, width: 0.42, height: 0.36 },
      { kind: "face", x: 0.4, y: 0.12, width: 0.24, height: 0.16 },
      { kind: "other", x: 0.16, y: 0.53, width: 0.66, height: 0.2 },
    ],
  },
  "resin-1": {
    body: `${room()}${softener(140, 110, 1.05)}<g>${beads(700, 1000, 170, 160, 3)}</g>`,
    subjects: [
      { kind: "product", x: 0.13, y: 0.07, width: 0.52, height: 0.6 },
      { kind: "other", x: 0.52, y: 0.58, width: 0.36, height: 0.13 },
    ],
  },
  "resin-2": {
    body: `${room(["#3c3424", "#18140c"], ["#2a2418", "#0f0d08"])}<g>${beads(512, 700, 520, 900, 7)}</g>`,
    subjects: [{ kind: "other", x: 0.05, y: 0.3, width: 0.9, height: 0.32 }],
  },
  "tank-1": {
    body: `${room(["#8fb6d6", "#d9e7f1"], ["#8a8178", "#4a443e"])}${tank(250, 380, 1.15)}`,
    subjects: [
      { kind: "product", x: 0.24, y: 0.24, width: 0.6, height: 0.42 },
      { kind: "other", x: 0.6, y: 0.36, width: 0.12, height: 0.06 },
    ],
  },
  "tank-2": {
    body: `${room(["#2c3238", "#12161a"])}<rect x="0" y="560" width="${W}" height="220" fill="url(#white)"/><circle cx="${W}" cy="670" r="150" fill="#22282e"/>${scaleCrust(860, 670, 230)}`,
    subjects: [{ kind: "other", x: 0.55, y: 0.28, width: 0.45, height: 0.3 }],
  },
  "maint-1": {
    body: `${room()}${softener(80, 100, 1)}${wrench(560, 1080)}${oring(700, 1010, 40)}${oring(800, 1030, 30)}<rect x="590" y="930" width="160" height="60" rx="14" fill="#f4f4f0"/>`,
    subjects: [
      { kind: "product", x: 0.08, y: 0.06, width: 0.5, height: 0.6 },
      { kind: "other", x: 0.55, y: 0.6, width: 0.38, height: 0.15 },
    ],
  },
  "maint-2": {
    body: `${room(["#46525c", "#1f262c"])}<g transform="translate(120 160) scale(2.3)"><rect x="95" y="40" width="120" height="130" rx="22" fill="url(#black)"/><rect x="120" y="70" width="70" height="40" rx="6" fill="#0b2233"/><rect x="126" y="78" width="58" height="24" rx="4" fill="#22c3e6" opacity="0.85"/></g>${wrench(240, 820)}${oring(460, 760, 50)}${oring(600, 790, 38)}`,
    subjects: [
      { kind: "product", x: 0.3, y: 0.15, width: 0.4, height: 0.25 },
      { kind: "other", x: 0.2, y: 0.47, width: 0.5, height: 0.16 },
    ],
  },
  "ro-1": {
    body: `${room(["#6b737a", "#30373d"])}${roUnit(300, 260)}`,
    subjects: [
      { kind: "product", x: 0.29, y: 0.17, width: 0.41, height: 0.42 },
    ],
  },
  "ro-2": {
    body: `${room(["#3d454c", "#181d22"])}<g transform="translate(-140 60) scale(1.55)">${roUnit(160, 100, true)}</g>`,
    subjects: [{ kind: "product", x: 0.14, y: 0.17, width: 0.7, height: 0.6 }],
  },
  "festival-1": {
    body: `${room(["#3a1f14", "#160a06"], ["#2a160e", "#100604"])}${rangoli(512, 1000, 380)}${diya(250, 820)}${diya(450, 760)}${diya(650, 760)}${diya(830, 820)}`,
    subjects: [{ kind: "other", x: 0.14, y: 0.48, width: 0.74, height: 0.26 }],
  },
  "festival-2": {
    body: `${room(["#2a140c", "#0c0503"], ["#1c0c06", "#080302"])}${diya(300, 520, 3.4)}`,
    subjects: [{ kind: "other", x: 0.2, y: 0.28, width: 0.6, height: 0.3 }],
  },
};

export const STAND_IN_IDS = Object.keys(SCENES);

export const standInArt = async (id) => {
  const scene = SCENES[id];
  if (!scene) throw new Error(`No stand-in scene "${id}"`);
  const buffer = await sharp(svg(scene.body))
    .composite([
      {
        input: Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><text x="${W - 24}" y="44" text-anchor="end" font-family="sans-serif" font-size="22" fill="#ffffff" fill-opacity="0.55">STAND-IN ART · production uses a checked GPT Image photo</text></svg>`,
        ),
      },
    ])
    .jpeg({ quality: 92 })
    .toBuffer();
  return { buffer, subjects: scene.subjects };
};
