// Sanitizes model-written SVG before it is rasterized. Allow-list based:
// anything not listed is dropped, so scripts, external references, embedded
// images, fonts and any text (the banner's text is added by the brand stage,
// and models must never draw a logo or lettering) cannot get through.

const MAX_SVG_CHARS = 200 * 1024;

const ALLOWED_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "title",
]);

const ALLOWED_ATTRS = new Set([
  "xmlns",
  "viewbox",
  "width",
  "height",
  "d",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "transform",
  "id",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "clip-path",
  "clippathunits",
  "preserveaspectratio",
  "fx",
  "fy",
]);

export class SvgError extends Error {
  constructor(message) {
    super(message);
    this.name = "SvgError";
    this.code = "INVALID_SVG";
  }
}

// url(#id) is the only url() allowed (gradients, clip paths).
const safeValue = (value) =>
  !/url\(\s*(?!['"]?#)/i.test(value) &&
  !/javascript:|data:|expression\(|@import/i.test(value);

export const sanitizeSvg = (input) => {
  const source = String(input || "")
    .replace(/```(?:svg|xml)?/gi, "")
    .trim();
  if (!source || source.length > MAX_SVG_CHARS)
    throw new SvgError("SVG is empty or too large");
  const start = source.search(/<svg[\s>]/i);
  const end = source.toLowerCase().lastIndexOf("</svg>");
  if (start < 0 || end < start) throw new SvgError("No <svg> element found");
  let svg = source.slice(start, end + 6);

  // Drop comments, CDATA, processing instructions and doctype first.
  svg = svg
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "");
  // Remove disallowed elements together with their content.
  svg = svg.replace(
    /<(script|style|text|tspan|textpath|foreignobject|image|use|a|font|iframe|metadata|animate\w*|set)\b[\s\S]*?(<\/\1\s*>|\/>)/gi,
    "",
  );

  let tagCount = 0;
  svg = svg.replace(
    /<(\/?)([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g,
    (_m, close, rawTag, attrs, selfClose) => {
      const tag = rawTag.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) return "";
      tagCount += 1;
      if (close) return `</${rawTag}>`;
      const kept = [];
      for (const match of attrs.matchAll(
        /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g,
      )) {
        const name = match[1].toLowerCase();
        const value = match[3] ?? match[4] ?? "";
        if (!ALLOWED_ATTRS.has(name) || !safeValue(value)) continue;
        kept.push(`${match[1]}="${value.replace(/"/g, "&quot;")}"`);
      }
      return `<${rawTag}${kept.length ? ` ${kept.join(" ")}` : ""}${selfClose ? "/" : ""}>`;
    },
  );

  if (tagCount < 3) throw new SvgError("SVG has no drawable content");
  if (!/^<svg\b[^>]*\bviewBox=/i.test(svg))
    throw new SvgError("SVG needs a viewBox");
  if (!/\bxmlns=/.test(svg.slice(0, svg.indexOf(">"))))
    svg = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return svg;
};
