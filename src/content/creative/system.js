// Aquakart social creative design system, shared by blog-derived Instagram
// posts, festival greetings and Image studio. Versioned: every creative made
// with it records CREATIVE_VERSION in its stage outputs, and the brand stage
// only uses the editorial layout for creatives that carry version >= 2, so
// jobs and concepts stored before it keep their original layout.
//
// Claude chooses the composition and describes the products; GPT Image
// makes logo-free, text-free artwork; sharp lays out the text and the real
// logo file (src/content/creative/editorial.js); a visual check
// (src/content/creative/visualCheck.js) runs before the post can be marked
// ready.

export const CREATIVE_VERSION = 2;

export const PALETTE = Object.freeze({
  navy: "#04192B",
  aqua: "#22C3E6",
  cyan: "#7FE3F5",
  white: "#FFFFFF",
  text: "#E2EEF5",
});

// The eight composition styles Claude picks from. `people` says whether a
// person is normally part of the style: "never", "optional" (only when the
// topic needs a person) or "expected".
export const COMPOSITIONS = Object.freeze({
  product_showcase: {
    label: "Product showcase",
    people: "never",
    art: "Premium product photography of the main product as the hero: three-quarter angle, sharp, filling the frame's visual area, on a refined architectural or utility-room background.",
  },
  technical_spotlight: {
    label: "Technical spotlight",
    people: "never",
    art: "Close, macro-style detail of the component that matters (control valve head, multiport valve, pressure gauge, resin bed, cartridge, impeller), crisp and engineered, the rest of the product softly out of focus.",
  },
  problem_solution: {
    label: "Problem and solution",
    people: "optional",
    art: "Show the water problem clearly and the product that solves it in the same believable space (e.g. limescale-stained fittings in the foreground, the softener installed and sharp beyond them). The problem must read at a glance without words.",
  },
  product_comparison: {
    label: "Product comparison",
    people: "never",
    art: "Two related products side by side at the same scale and the same light, both fully visible and clearly different, so the difference reads without text.",
  },
  installation_showcase: {
    label: "Installation showcase",
    people: "optional",
    art: "A realistic, neat installation: the product plumbed in with white PVC/CPVC pipes, valves and fittings in an Indian utility area, terrace or beside the sump, everything clean and professional.",
  },
  human_interaction: {
    label: "Human interaction",
    people: "expected",
    art: "A person using, checking or servicing the product naturally; the product stays the hero, sharp and fully visible, the person beside it and never in front of it.",
  },
  maintenance_education: {
    label: "Maintenance and education",
    people: "optional",
    art: "The maintenance step itself, clearly demonstrated on the right component (adding salt to the brine tank, backwash valve position, changing a cartridge), instructive and calm.",
  },
  seasonal_festival: {
    label: "Seasonal and festival",
    people: "optional",
    art: "The occasion's own decorations, light and colours in an Indian home, elegant and respectful; any water element appears naturally, never forced.",
  },
});
export const COMPOSITION_IDS = Object.freeze(Object.keys(COMPOSITIONS));

// How Aquakart's products really look, so Claude can describe them to GPT
// Image accurately. No model numbers, specifications or brand names: those
// come only from the catalogue and are never drawn.
export const PRODUCT_LIBRARY = Object.freeze([
  {
    id: "softener_automatic",
    match: /automatic.*soften|soften.*automatic|auto(matic)? softener/i,
    name: "automatic water softener",
    look: "a tall cylindrical FRP resin vessel (blue, grey or black) with a round electronic control valve head on top (small display, no readable text), plumbed in, standing beside its separate white or blue plastic brine (salt) tank with a lid",
  },
  {
    id: "softener_manual",
    match: /manual.*soften|soften.*manual/i,
    name: "manual water softener",
    look: "a cylindrical FRP resin vessel (blue, grey or black) with a manual multiport valve and a turning handle on top (no display), plumbed in, beside a separate plastic brine tank",
  },
  {
    id: "softener",
    match: /soften/i,
    name: "water softener",
    look: "a tall cylindrical FRP resin vessel (blue, grey or black) with a round control valve head on top, plumbed in with white PVC pipes, standing beside its separate white or blue plastic brine (salt) tank with a lid",
  },
  {
    id: "softener_sizes",
    match: /\b(8|25|40|100)\s?l(itre|iter)?s?\b/i,
    name: "water softener sizes",
    look: "an 8 L softener is about knee height (compact, under a sink or beside a washing machine); 25 L about waist height; 40 L about chest height; 100 L taller than a person's shoulder, for a whole building; all are cylindrical resin vessels with a valve head and a brine tank beside them",
  },
  {
    id: "sand_filter",
    match: /sand filter|multigrade|pressure sand/i,
    name: "sand filter",
    look: "a tall cylindrical FRP pressure vessel (blue, grey or black) with a multiport valve and a round pressure gauge on top, plumbed in with white PVC pipes",
  },
  {
    id: "iron_filter",
    match: /iron (removal )?filter|iron removal/i,
    name: "iron removal filter",
    look: "a tall cylindrical FRP pressure vessel like a sand filter (valve head with gauge on top), often installed beside the softener; nearby surfaces may show rust-orange iron stains",
  },
  {
    id: "ro_wall",
    match: /wall[- ]mounted.*ro|ro.*wall|ro (water )?purifier|water purifier/i,
    name: "wall-mounted RO purifier",
    look: "a slim domestic purifier cabinet (white, black or grey, glossy) mounted on a kitchen wall, with a small dispensing tap and a transparent or smoked tank window",
  },
  {
    id: "ro_under_counter",
    match: /under[- ]?(the[- ])?(counter|sink)/i,
    name: "under-counter RO purifier",
    look: "a compact RO unit with a row of white cylindrical filter cartridges and a small pressure tank, installed inside the cabinet under a kitchen sink, connected to a separate slim chrome faucet on the countertop",
  },
  {
    id: "pressure_pump",
    match: /pressure (booster )?pump|booster pump/i,
    name: "pressure booster pump",
    look: "a compact horizontal electric pump (blue, grey or steel) with a motor housing and a small pressure tank or pressure switch, plumbed into the home's water line",
  },
  {
    id: "submersible_pump",
    match: /submersible/i,
    name: "submersible pump",
    look: "a long slim stainless-steel cylindrical pump with its cable and delivery pipe, shown beside a borewell head or being lowered by a technician",
  },
  {
    id: "brine_tank",
    match: /brine|salt/i,
    name: "brine tank",
    look: "a square or round white/blue plastic tank with a lid, about knee to waist height, holding softener salt, connected to the softener by a thin brine line",
  },
  {
    id: "control_valve",
    match: /control valve|valve head|multiport/i,
    name: "control valve",
    look: "the round valve head mounted on top of a softener or filter vessel, with pipe connections and a small display or a multiport handle",
  },
  {
    id: "cartridge",
    match: /cartridge|sediment|carbon filter|spun/i,
    name: "filter cartridges",
    look: "white cylindrical filter cartridges in transparent or white housings, sometimes one opened to show a used (brown) and a new (white) cartridge",
  },
  {
    id: "whole_house",
    match: /whole[- ]house|whole home|entire home/i,
    name: "whole-house water treatment",
    look: "the treatment equipment side by side on the floor of a utility area, terrace or near the sump: sand/iron filter and softener vessels with a brine tank, joined by neat white PVC/CPVC pipes and valves to the home's storage tank",
  },
  {
    id: "hard_water_stains",
    match: /stain|scale|limescale|hard[- ]water/i,
    name: "hard-water stains",
    look: "white chalky limescale crust and dull spots on chrome taps, shower heads, tiles and glass shower screens in a bathroom",
  },
]);

// Library entries a text mentions (title, summary, keyword, staff note).
// An under-counter RO topic doesn't also get the wall-mounted look unless
// the text says "wall".
export const productLooksFor = (...texts) => {
  const haystack = texts.filter(Boolean).join(" \n ");
  const found = PRODUCT_LIBRARY.filter((entry) => entry.match.test(haystack));
  const underCounter = found.some((e) => e.id === "ro_under_counter");
  const specificSoftener = found.some((e) =>
    ["softener_automatic", "softener_manual"].includes(e.id),
  );
  return found.filter(
    (e) =>
      !(e.id === "ro_wall" && underCounter && !/wall/i.test(haystack)) &&
      !(e.id === "softener" && specificSoftener),
  );
};

// Output frames. Every frame has the same zones: the visual area at the top
// (the artwork, faded into the navy background) and the content band below
// it (headline on the left, the real logo on the right, supporting text
// under the headline). `safe` keeps text and the logo clear of Instagram's
// overlays (profile row, caption and buttons on Reels and Stories).
// `focus` is where the products must sit in the generated picture
// (fractions of its height), so the prompt and the layout agree.
// The dark fade above the text (composition v3), in fractions of the frame
// height: `length` of the smooth ramp (shortened down to `min` only when
// that keeps a face or product clear), `gap` between the ramp's end and the
// top of the text, and the overlay opacity reached there (`textOpacity`);
// it then turns solid navy over the text block.
const FEED_FADE = Object.freeze({
  length: 0.13,
  min: 0.07,
  gap: 0.012,
  textOpacity: 0.86,
});
const REEL_FADE = Object.freeze({
  length: 0.11,
  min: 0.06,
  gap: 0.01,
  textOpacity: 0.86,
});

export const EDITORIAL_FRAMES = Object.freeze({
  square: Object.freeze({
    id: "square",
    label: "Square post 1:1",
    width: 1000,
    height: 1000,
    providerSize: "1024x1024",
    margin: 64,
    // Feed posts have no Instagram overlay at the bottom: a smaller bottom
    // margin brings the text block down (composition v3).
    marginBottom: 44,
    safe: { top: 0, bottom: 0, left: 0, right: 0 },
    band: 300, // tallest text block; the block sits at the band's bottom
    fade: FEED_FADE,
    headline: { start: 64, min: 38 },
    focus: { top: 0.06, bottom: 0.62 },
    maxBytes: 700 * 1024,
  }),
  feed: Object.freeze({
    id: "feed",
    label: "Portrait feed 4:5",
    width: 1080,
    height: 1350,
    providerSize: "1024x1536",
    margin: 64,
    marginBottom: 48,
    safe: { top: 0, bottom: 0, left: 0, right: 0 },
    band: 370,
    fade: FEED_FADE,
    headline: { start: 74, min: 42 },
    focus: { top: 0.06, bottom: 0.6 },
    maxBytes: 1000 * 1024,
  }),
  reel: Object.freeze({
    id: "reel",
    label: "Reel / Story 9:16",
    width: 1080,
    height: 1920,
    providerSize: "1024x1536",
    margin: 64,
    // One 9:16 picture serves the Reel and the Story, so its safe area is
    // the union of both overlays: the Story header (top 14 %), the Reel
    // caption and Story reply bar (bottom 20 %) and, on the right, the
    // Reel's like / comment / share column that runs through the lower half
    // where the headline and logo sit (12 %).
    safe: { top: 0.14, bottom: 0.2, left: 0.06, right: 0.12 },
    band: 430,
    fade: REEL_FADE,
    headline: { start: 80, min: 46 },
    focus: { top: 0.12, bottom: 0.6 },
    maxBytes: 1200 * 1024,
  }),
});

// Where the products must sit in the generated picture, in words, for the
// art prompt (the layout reads the same `focus`).
export const framingNote = (frame) => {
  const { top, bottom } = frame.focus;
  const shape =
    frame.providerSize === "1024x1024" ? "square 1:1" : "portrait 2:3";
  return `${shape} frame. Place the main product fully inside the band from ${Math.round(top * 100)}% to ${Math.round(bottom * 100)}% of the picture's height, horizontally centred or on a deliberate third. Everything below ${Math.round(bottom * 100 + 8)}% of the height is a calm, dark floor or wall with no important detail (it fades into navy behind the headline).`;
};
