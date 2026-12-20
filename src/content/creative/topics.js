import { productLooksFor } from "./system.js";

// Topic-specific imagery (cinematic creatives, composition v4).
//
// Before Claude writes the creative direction, the blog's title, summary,
// keyword, category and opening text are read for the things the picture
// must show to be about THIS article, not a generic product photo:
//
//   water softeners around cats  -> softener + cat + drinking bowl
//   resin lifespan               -> softener + resin beads
//   overhead tank scaling        -> overhead tank + mineral deposits
//   electricity use              -> softener + electronic controller
//   sand filter maintenance      -> sand filter + maintenance parts
//
// The list goes into Claude's direction prompt (as subjects it must use),
// the GPT Image prompt (must be clearly visible) and the visual check
// (each one must be present, or the picture is rejected). People and
// animals are only ever required when the topic is about them.

export const TOPIC_SUBJECTS_VERSION = 1;
export const MAX_REQUIRED_SUBJECTS = 4;

// kind: product | part | animal | person | object | problem | occasion
export const TOPIC_RULES = Object.freeze([
  {
    id: "pet_cat",
    match: /\bcats?\b|\bkittens?\b|feline/i,
    subjects: [
      {
        name: "domestic cat",
        kind: "animal",
        look: "a healthy, calm house cat near the water, natural and relaxed, never posed at the camera",
      },
      {
        name: "pet drinking bowl",
        kind: "object",
        look: "a clean ceramic or steel pet water bowl filled with clear water, on the floor",
      },
    ],
  },
  {
    id: "pet_dog",
    match: /\bdogs?\b|\bpupp(y|ies)\b|canine/i,
    subjects: [
      {
        name: "dog",
        kind: "animal",
        look: "a calm, healthy family dog near its water bowl, natural, not posing",
      },
      {
        name: "pet drinking bowl",
        kind: "object",
        look: "a clean steel or ceramic pet water bowl filled with clear water",
      },
    ],
  },
  {
    id: "pets",
    match: /\bpets?\b/i,
    subjects: [
      {
        name: "pet drinking bowl",
        kind: "object",
        look: "a clean pet water bowl filled with clear water on the floor",
      },
    ],
  },
  {
    id: "resin",
    match: /\bresin\b|ion[- ]exchange/i,
    subjects: [
      {
        name: "ion-exchange resin beads",
        kind: "part",
        look: "a close, sharp view of small, glossy, amber-to-golden spherical resin beads (about 0.5-1 mm), e.g. spilling from a scoop or seen through a cut-away of the vessel",
      },
    ],
  },
  {
    id: "overhead_tank",
    match:
      /overhead (water )?tank|rooftop tank|terrace tank|water tank|sintex|storage tank/i,
    subjects: [
      {
        name: "overhead water tank",
        kind: "object",
        look: "a black or white cylindrical plastic water storage tank on an Indian terrace or rooftop with its inlet and outlet pipes",
      },
    ],
  },
  {
    id: "scaling",
    match:
      /\bscal(e|ing)\b|limescale|mineral deposit|calcium build|hard[- ]water (deposit|stain)|crust/i,
    subjects: [
      {
        name: "white mineral scale deposits",
        kind: "problem",
        look: "chalky white-grey calcium and magnesium crust clearly visible on the surface in question (tank inlet, pipe mouth, tap, heating element or tiles)",
      },
    ],
  },
  {
    id: "electricity",
    match:
      /electric(ity|al)?|power (use|consumption|bill)|energy|\bwatts?\b|\bunits?\b.*bill/i,
    subjects: [
      {
        name: "electronic control valve",
        kind: "part",
        look: "the softener's electronic control valve head seen close: a small lit display and buttons, with its slim power adaptor and cable plugged into a wall socket (no readable text on the display)",
      },
    ],
  },
  {
    id: "maintenance",
    match:
      /maint(ain|enance)|servic(e|ing)|cleaning|backwash|regenerat|replac(e|ing|ement)|top[- ]?up/i,
    subjects: [
      {
        name: "maintenance parts",
        kind: "part",
        look: "the parts a technician actually handles for this product: the valve head or multiport valve handle, opened lid, a scoop of salt or filter media, a spanner and fresh O-rings laid out neatly",
      },
    ],
  },
  {
    id: "sand_filter_media",
    match: /sand filter|multimedia filter|multi[- ]media/i,
    subjects: [
      {
        name: "filter media layers",
        kind: "part",
        look: "graded layers of filter sand and gravel (and anthracite when relevant) seen in a clear sample jar or a cut-away of the vessel",
      },
    ],
  },
  {
    id: "salt",
    match: /\bsalt\b|brine/i,
    subjects: [
      {
        name: "softener salt",
        kind: "object",
        look: "clean white salt pellets or crystals being added to the open brine tank",
      },
    ],
  },
  {
    id: "ro_maintenance",
    match:
      /\bro\b.*(maint|servic|filter change|membrane|cartridge)|membrane|purifier (maint|servic)/i,
    subjects: [
      {
        name: "RO membrane and cartridges",
        kind: "part",
        look: "the purifier's opened panel with its white cylindrical pre-filter cartridges and the long RO membrane housing, a fresh cartridge beside a used brown one",
      },
    ],
  },
  {
    id: "iron",
    match: /\biron\b|rust|reddish|orange stain|yellow water/i,
    subjects: [
      {
        name: "iron stains",
        kind: "problem",
        look: "orange-brown rust staining on a white wash basin, bucket or tiles, clearly visible",
      },
    ],
  },
  {
    id: "bathroom",
    match: /bath(room)?|shower|geyser|heater/i,
    subjects: [
      {
        name: "bathroom fittings",
        kind: "object",
        look: "chrome shower head, taps or a water heater in a premium Indian bathroom",
      },
    ],
  },
  {
    id: "skin_hair",
    match: /\bskin\b|\bhair\b|dry(ness)?|itch/i,
    subjects: [
      {
        name: "soft water from a tap",
        kind: "object",
        look: "clear water flowing from a chrome tap or shower into cupped hands, no face shown",
      },
    ],
  },
  {
    id: "festival",
    match:
      /diwali|deepavali|holi|pongal|sankranti|onam|ugadi|navratri|dussehra|eid|christmas|new year|independence day|republic day|ganesh|raksha|festival/i,
    subjects: [
      {
        name: "festival elements",
        kind: "occasion",
        look: "the occasion's own decorations and light in an Indian home (e.g. diyas and rangoli for Diwali, colours for Holi, a kolam for Pongal), elegant and respectful, no deities",
      },
    ],
  },
]);

const clean = (value) =>
  String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// The subjects a picture about this text must show. Title and keyword are
// read first and weigh most; the summary, category and article excerpt only
// add subjects when the title says nothing specific. Returns
// [{ id, name, kind, look, source }], at most MAX_REQUIRED_SUBJECTS, the
// product first.
export const requiredSubjects = ({
  title = "",
  keyword = "",
  summary = "",
  category = "",
  excerpt = "",
  occasion = "",
} = {}) => {
  const strong = clean(`${title} ${keyword} ${occasion}`);
  const weak = clean(
    `${summary} ${category} ${String(excerpt).slice(0, 1200)}`,
  );
  const out = [];
  const seen = new Set();
  const add = (subject, source, id) => {
    const key = subject.name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id, ...subject, source });
  };
  // The product the topic is about (title first, then the rest).
  const looks = productLooksFor(strong);
  const productLooks = looks.length
    ? looks
    : productLooksFor(strong, summary, category);
  const product = productLooks.find((l) => l.id !== "hard_water_stains");
  if (product)
    add(
      { name: product.name, kind: "product", look: product.look },
      "product",
      product.id,
    );
  const fromRules = (text, source) => {
    for (const rule of TOPIC_RULES)
      if (rule.match.test(text))
        for (const subject of rule.subjects) add(subject, source, rule.id);
  };
  fromRules(strong, "title");
  // Animals and people only when the title or keyword is about them: a
  // passing mention deep in the article never puts a cat in the picture.
  const titleCount = out.length;
  if (titleCount <= 1)
    for (const rule of TOPIC_RULES) {
      if (["pet_cat", "pet_dog", "pets", "festival"].includes(rule.id))
        continue;
      if (rule.match.test(weak))
        for (const subject of rule.subjects) add(subject, "article", rule.id);
    }
  // Maintenance pictures of a sand filter show the filter media; of an RO
  // purifier, its cartridges (the more specific rule wins over "parts").
  const ids = new Set(out.map((s) => s.id));
  const specific = ids.has("maintenance") && ids.has("ro_maintenance");
  const list = specific ? out.filter((s) => s.id !== "maintenance") : out;
  return list.slice(0, MAX_REQUIRED_SUBJECTS);
};

// Animals or people the topic itself needs (the only time they may appear).
export const livingSubjects = (subjects = []) =>
  subjects.filter((s) => s.kind === "animal" || s.kind === "person");

// The prompt block for Claude's direction.
export const requiredSubjectsBlock = (subjects = []) =>
  subjects.length
    ? `
Required visual subjects: this picture is about the article, not a generic product photo. Every one of these must be among your direction subjects (the product as "hero" when it is listed first; the others as "secondary") and clearly visible in the scene:
${subjects.map((s) => `  * ${s.name}: ${s.look}`).join("\n")}
${livingSubjects(subjects).length ? "" : "No animals in this picture: the topic doesn't need one.\n"}A second, different picture is made for slide 2: it must add information (a close-up of a listed part, the problem, or the maintenance step), never repeat the first picture.`
    : "";

// Required subjects Claude's direction leaves out (by name, loosely).
export const missingFromDirection = (subjects = [], direction) => {
  const names = (direction?.subjects || [])
    .map((s) => `${s.name} ${s.look}`.toLowerCase())
    .join(" | ");
  const scene = String(direction?.scene || "").toLowerCase();
  const words = (name) =>
    name
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length > 3);
  return subjects.filter((s) => {
    const keys = words(s.name);
    return !keys.some((k) => names.includes(k) || scene.includes(k));
  });
};

// The direction with the topic's required subjects attached (for the art
// prompt and the visual check). Animals and people are never required
// unless the topic is about them, and a direction that brings one the
// topic doesn't need is left to the visual check to reject.
export const attachRequired = (direction, input) => {
  if (!direction) return direction;
  const required = requiredSubjects(input).map(({ name, kind, look }) => ({
    name,
    kind,
    look,
  }));
  return required.length ? { ...direction, required } : direction;
};
