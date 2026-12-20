import { COMPOSITIONS, framingNote } from "./system.js";

// GPT Image prompt for one editorial artwork from Claude's direction.
// Aspect-aware: the frame says where the products must sit so the layout
// can fade the lower part into navy behind the text. The artwork never has
// text or a logo: the real Aquakart logo file is added later.

const clean = (value) =>
  String(value || "")
    .trim()
    .replace(/[.\s]+$/u, "");

export const buildArtPrompt = ({
  direction,
  frame,
  variation = 0,
  references = [],
  retryNote = null,
}) => {
  const style =
    COMPOSITIONS[direction.composition] || COMPOSITIONS.product_showcase;
  const hero =
    direction.subjects.find((s) => s.role === "hero") || direction.subjects[0];
  const others = direction.subjects.filter((s) => s !== hero);
  return [
    "Premium editorial advertising photograph for a water-treatment brand, in the style of a luxury magazine advertisement.",
    "Photo-realistic, shot on a full-frame camera with a prime lens, realistic depth of field, soft directional light, subtle reflections, realistic contact shadows, carefully controlled contrast, true-to-life colours with a cool deep-navy and aqua grade.",
    `Composition style: ${style.label}. ${style.art}`,
    `The message the picture must make clear without any words: ${clean(direction.message)}.`,
    `HERO PRODUCT (the reason for this photo): ${hero.name}, ${clean(hero.look)}. It is sharp, fully in frame, physically accurate and instantly recognisable; never cropped, blurred, distorted, hidden or replaced by a generic tank or a different appliance.`,
    others.length
      ? `Also in the picture: ${others.map((s) => `${s.name} (${clean(s.look)})`).join("; ")}.`
      : "",
    references.length
      ? `The reference image${references.length > 1 ? "s show" : " shows"} the real catalogue product${references.length > 1 ? "s" : ""}: reproduce ${references.length > 1 ? "their" : "its"} shape, proportions, colours and parts faithfully, but leave out any printed text, labels, stickers and logos.`
      : "",
    direction.required?.length
      ? `MUST CLEARLY SHOW (this picture is about the article, not a generic product photo): ${direction.required.map((r) => `${r.name} (${clean(r.look)})`).join("; ")}. Each one sharp, recognisable and in the frame.`
      : "",
    direction.required?.length &&
    !direction.required.some((r) => r.kind === "animal")
      ? "No animals or pets."
      : "",
    direction.humanPresence?.needed && direction.people
      ? `Person: ${clean(direction.people)}. The person stands beside or behind the hero product and never covers it; the product stays the visual focus.`
      : "No people, no hands, no faces.",
    `Scene: ${clean(direction.scene)}.`,
    direction.lighting ? `Light: ${clean(direction.lighting)}.` : "",
    direction.background ? `Background: ${clean(direction.background)}.` : "",
    direction.detail
      ? `Make sure ${clean(direction.detail.subject)} is clearly visible and in focus (a close-up crop of it is used as an inset). Keep the lower right of the frame free of the hero product.`
      : "",
    `Framing: ${framingNote(frame)}`,
    "Clean, uncluttered and premium: no decoration, no props that don't belong, no visual noise.",
    "Absolutely no text, letters, numbers, labels, signage, captions, logos, watermarks or brand names anywhere, including on the products and their displays.",
    retryNote
      ? `Avoid these problems seen in an earlier attempt: ${clean(retryNote)}.`
      : "",
    variation
      ? `Variation ${variation}: use a clearly different camera angle and arrangement.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
};
