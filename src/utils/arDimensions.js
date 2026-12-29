// Deterministic extraction of physical dimensions from catalogue text.
// Nothing is guessed: whatever is missing, unlabelled, unitless or implausible
// is reported in `issues` and staff confirm it before a model is approved.

const UNIT_MM = {
  mm: 1,
  millimetre: 1,
  millimeter: 1,
  cm: 10,
  centimetre: 10,
  centimeter: 10,
  m: 1000,
  metre: 1000,
  meter: 1000,
  in: 25.4,
  inch: 25.4,
  '"': 25.4,
  "″": 25.4,
  ft: 304.8,
  feet: 304.8,
  foot: 304.8,
};
const UNIT =
  '(millimet(?:re|er)s?|centimet(?:re|er)s?|met(?:re|er)s?|inch(?:es)?|feet|foot|mm|cm|ft|in|m|"|″)(?![a-z])';
const AXIS =
  "(length|width|breadth|depth|height|diameter|dia\\.?|ø|[lwbdh])(?![a-z])";
const PART = `(?:${AXIS}\\s*[:=]?\\s*)?(\\d{1,6}(?:\\.\\d{1,3})?)\\s*(?:${UNIT})?\\s*(?:\\(?\\s*${AXIS}\\s*\\)?)?\\s*(?:${UNIT})?`;
const SEPARATOR = "\\s*(?:x|×|\\*|by)\\s*";
const TRIPLE = new RegExp(
  `${PART}${SEPARATOR}${PART}(?:${SEPARATOR}${PART})?`,
  "gi",
);

export const AR_MIN_MM = 20;
export const AR_MAX_MM = 5000;
// No product in this catalogue is under 100 mm on every side: smaller values
// mean the unit is wrong (e.g. centimetres written under a "mm" heading).
const SUSPICIOUS_MAX_MM = 100;

const axisOf = (raw = "") => {
  const value = raw.toLowerCase().replace(".", "");
  if (!value) return null;
  if (value === "ø" || value.startsWith("dia")) return "diameter";
  if (value === "b" || value === "breadth") return "width";
  if (value === "d" || value === "depth") return "depth";
  return { l: "length", w: "width", h: "height" }[value[0]] || null;
};
const unitOf = (raw = "") => {
  const value = raw.toLowerCase();
  if (UNIT_MM[value]) return value;
  if (value === "inches") return "inch";
  return UNIT_MM[value.replace(/s$/, "")] ? value.replace(/s$/, "") : null;
};
const round = (value) => Math.round(value * 10) / 10;

const ENTITIES = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  times: "×",
};
const decode = (text) =>
  text
    .replace(/&([a-z]+);/gi, (all, name) => ENTITIES[name.toLowerCase()] ?? all)
    .replace(/&#(\d+);/g, (all, code) =>
      Number(code) < 0x110000 ? String.fromCodePoint(Number(code)) : all,
    );
// Some descriptions hold escaped HTML inside HTML, so tags are removed twice.
const linesOf = (html) => {
  const strip = (value) => decode(value.replace(/<[^<>]*>/g, "\n"));
  return strip(strip(String(html || "")))
    .split(/\n+/)
    .map((line) => line.slice(0, MAX_LINE).replace(/\s+/g, " ").trim())
    .filter(Boolean);
};

// A specification line is short; longer ones are prose (and slow to match).
const MAX_LINE = 400;

const LABEL = /\b(dimensions?|size)\b/i;

const parseMatch = (match, labelUnit) => {
  const issues = [];
  const parts = [];
  for (let i = 0; i < 3; i += 1) {
    const [before, value, unitA, after, unitB] = match.slice(
      1 + i * 5,
      6 + i * 5,
    );
    if (value !== undefined)
      parts.push({
        value: Number(value),
        axis: axisOf(before || after),
        unit: unitOf(unitA || unitB),
      });
  }
  const units = [...new Set(parts.map((part) => part.unit).filter(Boolean))];
  let unit = units[0] || labelUnit;
  if (units.length > 1) issues.push("MIXED_UNITS");
  if (units.length && labelUnit && UNIT_MM[units[0]] !== UNIT_MM[labelUnit])
    issues.push("UNIT_CONFLICT");
  if (!unit) {
    issues.push("UNIT_MISSING");
    unit = "mm";
  }
  const out = { length: null, width: null, height: null, diameter: null };
  const labelled = parts.filter((part) => part.axis).length;
  if (labelled && labelled < parts.length) issues.push("AXES_INCOMPLETE");
  if (!labelled) {
    issues.push("AXES_UNLABELLED");
    ["length", "width", "height"].forEach((axis, i) => {
      if (parts[i]) parts[i].axis = axis;
    });
  }
  // "W x D x H" names the front width and the depth: keep both, as
  // length = front width and width = depth.
  const hasLength = parts.some((part) => part.axis === "length");
  const hasDepth = parts.some((part) => part.axis === "depth");
  for (const part of parts) {
    if (!part.axis) continue;
    let { axis } = part;
    if (hasDepth && !hasLength && axis === "width") axis = "length";
    else if (axis === "depth") axis = "width";
    if (out[axis] !== null) issues.push("AXES_REPEATED");
    out[axis] = round(part.value * UNIT_MM[part.unit || unit]);
  }
  if (out.diameter !== null) {
    out.length ??= out.diameter;
    out.width ??= out.diameter;
  }
  return { ...out, unit, issues, sourceText: match[0].trim() };
};

export const dimensionProblems = ({ length, width, height } = {}) => {
  const values = [length, width, height];
  if (values.some((value) => !Number.isFinite(value) || value <= 0))
    return ["DIMENSIONS_MISSING"];
  if (values.some((value) => value < AR_MIN_MM || value > AR_MAX_MM))
    return ["DIMENSIONS_OUT_OF_RANGE"];
  if (Math.max(...values) < SUSPICIOUS_MAX_MM)
    return ["DIMENSIONS_IMPLAUSIBLE"];
  return [];
};

/**
 * Reads "Dimensions" from a product description.
 * status: "ok" | "needs_review" | "missing".
 */
export const extractDimensions = (html) => {
  const lines = linesOf(html);
  const found = [];
  lines.forEach((line, index) => {
    if (!LABEL.test(line)) return;
    const labelUnit = unitOf(
      new RegExp(`\\(\\s*(?:in\\s+)?${UNIT}\\s*\\)`, "i").exec(line)?.[1],
    );
    // The value is on the label's own line or on the next one.
    for (const text of [line, lines[index + 1] || ""]) {
      const matches = [...text.matchAll(TRIPLE)];
      if (matches.length) {
        matches.forEach((match) => found.push(parseMatch(match, labelUnit)));
        return;
      }
    }
  });
  if (!found.length)
    return {
      status: "missing",
      dimensionsMm: null,
      diameterMm: null,
      unit: null,
      sourceText: null,
      issues: ["DIMENSIONS_MISSING"],
    };
  const [first] = found;
  const issues = new Set(first.issues);
  const key = ({ length, width, height }) => [length, width, height].join("x");
  if (new Set(found.map(key)).size > 1) issues.add("CONFLICTING_VALUES");
  const { length, width, height } = first;
  dimensionProblems({ length, width, height }).forEach((issue) =>
    issues.add(issue),
  );
  return {
    status: issues.size ? "needs_review" : "ok",
    dimensionsMm: { length, width, height },
    diameterMm: first.diameter,
    unit: first.unit,
    sourceText: first.sourceText,
    issues: [...issues],
  };
};
