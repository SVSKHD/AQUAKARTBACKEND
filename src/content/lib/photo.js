import sharp from "sharp";
import { jaccard, trigrams } from "./dedupe.js";

// Photo-realistic Instagram pictures from the image provider (OpenAI GPT
// Image 2.6 by default; Gemini when switched on). Claude writes the scene;
// the provider makes the picture; the brand stage adds the text and the real
// logo file. Two duplicate checks:
//   - scenes: a new scene must not read like one used recently (trigrams)
//   - pictures: a new picture must not look like one made recently
//     (64-bit difference hash, compared by Hamming distance)

export const SCENE_SIMILARITY = 0.6;
export const IMAGE_DISTANCE = 10; // of 64 bits: below this = same picture
const MAX_TRIES = 3; // free/legacy providers; paid providers pass maxTries 1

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

// Image studio: the products are the main subject. They come first, with
// how each really looks, then the people (who must not hide them), then the
// scene. Without subjects (older concepts) it is the plain photo prompt.
export const buildStudioPhotoPrompt = ({
  scene,
  subjects = [],
  people = null,
  variation = 0,
}) => {
  const list = (subjects || []).filter((s) => s?.name && s?.look);
  if (!list.length) return buildPhotoPrompt({ scene, variation });
  return [
    "Photo-realistic, high-quality photograph, natural light, shot on a",
    "professional DSLR, sharp focus, true-to-life colours.",
    `MAIN SUBJECT, the reason for this photo: ${list
      .map((s) => `${s.name} (${s.look})`)
      .join("; ")}.`,
    "The main subject must be clearly visible, in sharp focus, fully in the",
    "frame (not cropped, hidden, blurred or replaced by a generic tank or",
    "appliance) and, together, fill roughly half of the picture.",
    people
      ? `People: ${people}. They stand beside or work on the main subject and never block it.`
      : "",
    `Scene: ${String(scene)
      .trim()
      .replace(/[.\s]+$/u, "")}.`,
    "Setting: a real Indian home, terrace, utility area or neighbourhood,",
    "clean and believable. Keep the top-left corner and the bottom third calm",
    "and uncluttered (text and a logo are added there later).",
    "Absolutely no text, letters, numbers, signage, captions, logos,",
    "watermarks or brand names anywhere, including on any appliance.",
    variation
      ? `Variation ${variation}: use a clearly different camera angle, framing and arrangement.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
};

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

// Asks for the scene up to maxTries times, each later try asking for a
// different angle, until the picture differs from recent ones.
export const generatePhoto = async ({
  generate,
  model,
  scene,
  recent = [],
  signal,
  maxTries = MAX_TRIES,
  label = "The image provider",
  promptFor = (variation) => buildPhotoPrompt({ scene, variation }),
  // Creative v2: a later paid try after a rejected picture starts at the
  // next variation (its own idempotency key).
  firstVariation = 0,
}) => {
  const tried = [];
  for (
    let variation = firstVariation;
    variation < firstVariation + maxTries;
    variation += 1
  ) {
    const raw = await generate({
      model,
      prompt: promptFor(variation),
      variation,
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
    `${label} made pictures too close to recent posts (${maxTries} ${maxTries === 1 ? "try" : "tries"})`,
    // A paid provider is not asked again automatically.
    { tried, retryable: maxTries > 1 },
  );
};
