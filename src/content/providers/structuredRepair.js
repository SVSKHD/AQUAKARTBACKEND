// Repairs small overruns in a Claude structured reply before validation.
//
// Structured outputs guarantee the JSON shape, not zod's lengths: Claude
// sometimes writes a banner subline of 95 characters when 90 is the limit.
// Failing the whole step for that throws away a full article (and the retry
// often overshoots again), so only these safe cases are repaired:
//   - a short text field (limit <= 300 characters) that contains spaces is cut
//     at the last word boundary within the limit (trailing punctuation that
//     would dangle is removed);
//   - a list with too many items keeps the first ones up to the limit.
// Anything else (long fields such as article HTML, slugs, too-short text,
// wrong enums) is left alone, so validation still fails and the stage retries.

export const SHORT_TEXT_LIMIT = 300;

const getAt = (root, path) => path.reduce((node, key) => node?.[key], root);

const setAt = (root, path, value) => {
  const parent = getAt(root, path.slice(0, -1));
  if (parent && typeof parent === "object") parent[path.at(-1)] = value;
};

export const shortenText = (value, max) => {
  const text = String(value).trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  if (space <= 0) return null;
  return cut
    .slice(0, space)
    .replace(/[\s,;:–—-]+$/u, "")
    .trim();
};

// Returns { data, repaired: [path strings] } or null when nothing safe could
// be repaired. `issues` are zod issues from safeParse.
export const repairOverruns = (raw, issues) => {
  if (!raw || typeof raw !== "object") return null;
  const data = structuredClone(raw);
  const repaired = [];
  for (const issue of issues) {
    if (issue.code !== "too_big" || !Array.isArray(issue.path)) return null;
    const value = getAt(data, issue.path);
    const max = Number(issue.maximum);
    if (!Number.isFinite(max)) return null;
    if (issue.origin === "string" && typeof value === "string") {
      if (max > SHORT_TEXT_LIMIT) return null;
      const short = shortenText(value, max);
      if (!short) return null;
      setAt(data, issue.path, short);
    } else if (issue.origin === "array" && Array.isArray(value)) {
      setAt(data, issue.path, value.slice(0, max));
    } else {
      return null;
    }
    repaired.push(issue.path.join("."));
  }
  return repaired.length ? { data, repaired } : null;
};

// Parser for zodOutputFormat: JSON → zod; on failure try repairOverruns once
// and validate again. Throws the SDK-style message the caller already maps to
// INVALID_OUTPUT. `onRepair(paths)` is told which fields were shortened.
export const repairingParser =
  (schema, onRepair = () => {}) =>
  (content) => {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new Error(
        `Failed to parse structured output as JSON: ${error?.message || error}`,
      );
    }
    const first = schema.safeParse(parsed);
    if (first.success) return first.data;
    const fixed = repairOverruns(parsed, first.error.issues);
    if (fixed) {
      const second = schema.safeParse(fixed.data);
      if (second.success) {
        onRepair(fixed.repaired);
        return second.data;
      }
    }
    const issues = first.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Failed to parse structured output: ${issues}`);
  };
