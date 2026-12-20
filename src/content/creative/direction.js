import { z } from "zod";
import {
  COMPOSITIONS,
  COMPOSITION_IDS,
  CREATIVE_VERSION,
  productLooksFor,
} from "./system.js";
import { requiredSubjects, requiredSubjectsBlock } from "./topics.js";

// Claude's creative direction for one social picture: what the picture must
// communicate, which composition style, which products (with how they
// really look, and the catalogue product when there is one), whether a
// person is genuinely needed, the scene, light and background, an optional
// detail for the overlapping inset, and the Reel motion. Shared by the blog
// square posts, festival greetings and Image studio.

const text = (min, max) => z.string().trim().min(min).max(max);

export const SCENE_TARGET = 700;
export const SCENE_MAX = 1200;

export const directionSubjectSchema = z.object({
  name: text(2, 60),
  look: text(20, 400),
  // A product id from the catalogue list in the prompt, or null.
  catalogueId: z.string().nullable(),
  role: z.enum(["hero", "secondary"]),
});

export const directionSchema = z.object({
  message: text(10, 220),
  composition: z.enum(COMPOSITION_IDS),
  compositionReason: text(10, 220),
  subjects: z.array(directionSubjectSchema).min(1).max(3),
  humanPresence: z.object({
    needed: z.boolean(),
    reason: text(5, 220),
  }),
  people: z.string().trim().max(300).nullable(),
  scene: text(40, SCENE_MAX),
  lighting: text(10, 200),
  background: text(10, 200),
  detail: z
    .object({
      subject: text(3, 120),
      why: text(5, 200),
    })
    .nullable(),
  motion: z.enum(["still", "slow_zoom_in", "slow_zoom_out"]),
});

// The fields a direction adds to a write schema (Claude returns them flat
// next to the caption/headline fields).
export const withDirection = (schema) =>
  schema.extend({ direction: directionSchema });

const bullet = (items, empty = "  (none)") =>
  items.length ? items.map((s) => `  * ${s}`).join("\n") : empty;

// Catalogue products this post may feature: [{ id, title, brand }].
const catalogueLines = (products = []) =>
  products.map(
    (p) => `${p.title}${p.brand ? ` [${p.brand}]` : ""} (catalogueId: ${p.id})`,
  );

// The direction instructions appended to a channel prompt.
export const buildDirectionBlock = ({
  title,
  summary = null,
  keyword = null,
  category = null,
  note = null,
  occasion = null,
  products = [],
  recentScenes = [],
  avoid = null,
  excerpt = null,
}) => {
  const looks = productLooksFor(title, summary, keyword, note, category);
  const required = requiredSubjects({
    title,
    keyword,
    summary,
    category,
    excerpt: [note, excerpt].filter(Boolean).join(" "),
    occasion: occasion ? String(occasion).split("(")[0] : "",
  });
  return `
Creative direction ("direction"): before anything is drawn, decide how ONE premium Aquakart advertising picture communicates this topic even without its headline. The artwork is made by an image model and shown as a large rounded photo card filling most of the frame; the headline, a short answer and the real Aquakart logo are added later over a short, local navy (#04192B) shade at the bottom of the photo, in an editorial magazine-advert layout. The artwork itself never contains text, logos, labels or watermarks.
${category ? `Category: ${category}\n` : ""}${occasion ? `Occasion: ${occasion}\n` : ""}
- message: the customer problem or educational point the picture must make clear, in one sentence.
- composition: pick the ONE style that best communicates the message:
${Object.entries(COMPOSITIONS)
  .map(([id, c]) => `  * ${id}: ${c.label}. ${c.art}`)
  .join("\n")}
- compositionReason: why this style suits this topic better than the others.
- subjects: the products or objects the picture is about (1-3), exactly one with role "hero". The hero is the product the topic is about; never replace it with an unrelated appliance or a generic tank. For each give name, look (what the real thing looks like, its size relative to a person and where it stands; use the product looks below) and catalogueId (the id of the matching catalogue product below, or null; never invent one). Don't invent model numbers, capacities, specifications or brand names.
- humanPresence: needed is true ONLY when the message needs a person (using, servicing or demonstrating something, or a festival moment); product, technical, comparison and most installation pictures have no person. Give the reason.
- people: when needed, who and what they do (Indian, natural, not posing at the camera), standing beside or behind the hero, never in front of it or hiding it; null when not needed.
- scene: the photograph in 2-4 sentences and at most ${SCENE_TARGET} characters: the place (a premium Indian home, utility area, terrace, bathroom, kitchen, pump room or a refined architectural setting), the camera angle and distance, how the subjects are arranged. Refer to subjects by name only. Cinematic and editorial, not a stock lifestyle photo. No deities or religious figures.
- lighting: the light (soft directional daylight, low-key studio light with a rim light, warm festive light…).
- background: the background and surfaces (dark slate wall, polished concrete floor, marble, teak, tiled utility wall…), calm and dark enough to fade into navy at the bottom.
- detail: a component or close-up worth showing as a small overlapping inset (e.g. the control valve head, the pressure gauge, salt in the brine tank, the cartridge) when it adds information; null when one strong photograph says it better. The inset is cut from the same picture, so the detail must be visible in the scene.
- motion: for the Reel version, "slow_zoom_in" or "slow_zoom_out" when a gentle cinematic move suits the picture, "still" for detailed technical or comparison pictures.
- The scene (place, angle, arrangement) must differ clearly from these recent ones; the same products may appear again:
${bullet(recentScenes.slice(0, 20), "  (none yet)")}
${avoid ? `- Your last scene was too close to this recent one; change the place, the arrangement and the camera angle:\n  * ${avoid}\n` : ""}
Catalogue products you may name as catalogueId:
${bullet(catalogueLines(products))}

Product looks (how these really look):
${bullet(
  looks.map((l) => `${l.name}: ${l.look}`),
  "  (use your knowledge of real Indian water-treatment equipment; keep it plain and accurate)",
)}${requiredSubjectsBlock(required)}`;
};

// Normalised direction as stored in stage outputs (null when missing).
export const normalizeDirection = (direction) => {
  if (!direction || typeof direction !== "object") return null;
  const subjects = (Array.isArray(direction.subjects) ? direction.subjects : [])
    .map((s) => ({
      name: String(s?.name || "").trim(),
      look: String(s?.look || "").trim(),
      catalogueId:
        typeof s?.catalogueId === "string" && s.catalogueId.trim()
          ? s.catalogueId.trim()
          : null,
      role: s?.role === "secondary" ? "secondary" : "hero",
    }))
    .filter((s) => s.name && s.look);
  if (!subjects.length || !direction.scene) return null;
  if (!subjects.some((s) => s.role === "hero")) subjects[0].role = "hero";
  const composition = COMPOSITION_IDS.includes(direction.composition)
    ? direction.composition
    : "product_showcase";
  const needed = Boolean(direction.humanPresence?.needed);
  return {
    version: CREATIVE_VERSION,
    message: String(direction.message || "").trim(),
    composition,
    compositionReason: String(direction.compositionReason || "").trim(),
    subjects,
    humanPresence: {
      needed,
      reason: String(direction.humanPresence?.reason || "").trim(),
    },
    // A person only when the direction says one is needed.
    people: needed ? String(direction.people || "").trim() || null : null,
    scene: String(direction.scene).trim(),
    lighting: String(direction.lighting || "").trim(),
    background: String(direction.background || "").trim(),
    detail:
      direction.detail?.subject && String(direction.detail.subject).trim()
        ? {
            subject: String(direction.detail.subject).trim(),
            why: String(direction.detail.why || "").trim(),
          }
        : null,
    motion: ["slow_zoom_in", "slow_zoom_out"].includes(direction.motion)
      ? direction.motion
      : "still",
    // Cinematic v3: the topic's required visual subjects (topics.js),
    // attached by the write stage; kept when a stored direction is read.
    ...(Array.isArray(direction.required) && direction.required.length
      ? {
          required: direction.required
            .filter((r) => r?.name)
            .slice(0, 4)
            .map((r) => ({
              name: String(r.name).trim(),
              kind: String(r.kind || "object"),
              look: String(r.look || "").trim(),
            })),
        }
      : {}),
  };
};

// Catalogue ids Claude picked that are really in the list (others dropped).
export const keepKnownCatalogueIds = (direction, products = []) => {
  if (!direction) return direction;
  const known = new Set(products.map((p) => String(p.id)));
  return {
    ...direction,
    subjects: direction.subjects.map((s) => ({
      ...s,
      catalogueId:
        s.catalogueId && known.has(s.catalogueId) ? s.catalogueId : null,
    })),
  };
};

// Older Image studio concepts (subjects/people, no direction): a direction
// built from them, so a "same concept" requeue still works with the
// editorial layout. Without subjects there is nothing to build from (null:
// the older layout is used).
export const directionFromLegacyConcept = (concept) => {
  const subjects = (Array.isArray(concept?.subjects) ? concept.subjects : [])
    .filter((s) => s?.name && s?.look)
    .slice(0, 3);
  if (!subjects.length || !concept?.scene) return null;
  return normalizeDirection({
    message: concept.headline || concept.scene.slice(0, 200),
    composition: concept.people ? "human_interaction" : "product_showcase",
    compositionReason: "Concept saved before the creative system had styles",
    subjects: subjects.map((s, index) => ({
      ...s,
      catalogueId: null,
      role: index === 0 ? "hero" : "secondary",
    })),
    humanPresence: {
      needed: Boolean(concept.people),
      reason: concept.people
        ? "The saved concept has people"
        : "None in the saved concept",
    },
    people: concept.people || null,
    scene: concept.scene,
    lighting: "soft natural daylight",
    background: "the setting in the scene",
    detail: null,
    motion: "still",
  });
};
