import sharp from "sharp";
import { jaccard, trigrams } from "./dedupe.js";

// Photo-realistic Instagram pictures from Gemini (Nano Banana). Claude
// writes the scene; Gemini makes the picture; the brand stage adds the text
// and the real logo file. Two duplicate checks:
//   - scenes: a new scene must not read like one used recently (trigrams)
//   - pictures: a new picture must not look like one made recently
//     (64-bit difference hash, compared by Hamming distance)

export const SCENE_SIMILARITY = 0.6;
export const IMAGE_DISTANCE = 10; // of 64 bits: below this = same picture
const MAX_TRIES = 3;

export const buildPhotoPrompt = ({ scene, variation = 0 }) =>
  [
    "Photo-realistic, high-quality lifestyle photograph, natural soft light,",
    "shot on a professional DSLR, 1:1 square, sharp focus, true-to-life colours.",
    `Scene: ${scene}.`,
    "Setting: a modern Indian home or neighbourhood, warm and inviting, clean",
    "composition. Keep the top-left corner and the bottom third calm and",
    "uncluttered (text and a logo are added there later).",
    "Absolutely no text, letters, numbers, signage, captions, logos,",
    "watermarks or brand names anywhere, including on any appliance.",
    variation
      ? `Variation ${variation}: use a clearly different camera angle, framing and arrangement.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");

// 9x8 greyscale difference hash as 16 hex characters.
export const imageHash = async (buffer) => {
  const { data } = await sharp(buffer, { limitInputPixels: 50_000_000 })
    .greyscale()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  let bits = 0n;
  for (let row = 0; row < 8; row += 1)
    for (let col = 0; col < 8; col += 1) {
      bits <<= 1n;
      if (data[row * 9 + col] > data[row * 9 + col + 1]) bits |= 1n;
    }
  return bits.toString(16).padStart(16, "0");
};

export const hashDistance = (a, b) => {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (x) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
};

export const closestImage = (hash, recent = []) => {
  let best = null;
  for (const item of recent) {
    if (!item?.hash || !/^[0-9a-f]{16}$/.test(item.hash)) continue;
    const distance = hashDistance(hash, item.hash);
    if (!best || distance < best.distance) best = { ...item, distance };
  }
  return best;
};

export const similarScene = (scene, recentScenes = []) => {
  const grams = trigrams(scene);
  let best = null;
  for (const other of recentScenes) {
    if (!other) continue;
    const score = jaccard(grams, trigrams(other));
    if (!best || score > best.score) best = { scene: other, score };
  }
  return best && best.score >= SCENE_SIMILARITY ? best : null;
};

export class PhotoError extends Error {
  constructor(code, message, { retryable = true, tried = [] } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.tried = tried;
  }
}

// Asks Gemini for the scene up to 3 times, each later try asking for a
// different angle, until the picture differs from recent ones.
export const generatePhoto = async ({
  generate,
  model,
  scene,
  recent = [],
  signal,
}) => {
  const tried = [];
  for (let variation = 0; variation < MAX_TRIES; variation += 1) {
    const raw = await generate({
      model,
      prompt: buildPhotoPrompt({ scene, variation }),
      signal,
    });
    const hash = await imageHash(raw.buffer);
    const match = closestImage(hash, recent);
    if (!match || match.distance >= IMAGE_DISTANCE)
      return { ...raw, hash, variation, tried };
    tried.push({ variation, hash, sameAs: match.ref || null });
  }
  throw new PhotoError(
    "DUPLICATE_IMAGE",
    `Gemini made pictures too close to recent posts ${MAX_TRIES} times`,
    { tried },
  );
};
