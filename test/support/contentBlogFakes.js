import { matchesGroup } from "../../src/content/channels/blog/topicMix.js";
import sharp from "sharp";
import { normalizeTitle, trigrams } from "../../src/content/lib/dedupe.js";

// Fakes for the blog stages: repo, Claude, image providers, uploader.

export const DEDUPE = {
  topicCooldownDays: 90,
  titleSimilarity: 0.5,
  embeddingSimilarity: 0.85,
  embeddingModel: "@cf/baai/bge-base-en-v1.5",
};

export const blogSettings = (images = {}) => ({
  enabled: true,
  timezone: "Asia/Kolkata",
  slots: [{ name: "afternoon", prepareAt: "09:00", draftBy: "12:00" }],
  dedupe: DEDUPE,
  bufferTarget: 5,
  images: {
    mode: "svg",
    providerOrder: ["cloudflare", "gemini"],
    cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
    geminiModel: "gemini-2.5-flash-image",
    logo: {
      originalUrl: "https://res.cloudinary.com/demo/logo.png",
      whiteUrl: "https://res.cloudinary.com/demo/logo-white.png",
      widthPercent: 16,
      clearSpaceRatio: 0.25,
    },
    ...images,
  },
});

export const fakeRepo = ({ blogs = [], topics = [] } = {}) => {
  const index = blogs.map((b) => ({
    title: b.title,
    slug: b.slug,
    trigrams: trigrams(b.title),
  }));
  const state = {
    topics: topics.map((t, i) => ({
      _id: `t${i + 1}`,
      status: "available",
      useCount: 0,
      ...t,
    })),
    blocked: [],
    refreshed: 0,
  };
  return {
    state,
    index,
    async refreshIndex() {
      state.refreshed += 1;
      return { indexed: 0 };
    },
    async listIndex() {
      return index;
    },
    async loadCatalog() {
      return {
        categories: [{ _id: "c1", title: "Water Purifiers" }],
        subCategories: [{ _id: "s1", title: "RO Purifiers", category: "c1" }],
        products: [
          {
            _id: "p1",
            title: "Aqua RO 7L",
            brand: "Aquakart",
            category: "c1",
            subCategory: "s1",
          },
        ],
      };
    },
    async slugExists(slug) {
      return blogs.some((b) => b.slug === slug);
    },
    async uniqueSlug(base) {
      let slug = base;
      for (let n = 2; blogs.some((b) => b.slug === slug); n += 1)
        slug = `${base}-${n}`;
      return slug;
    },
    async listTopicTitles() {
      return state.topics.map((t) => t.title);
    },
    async insertTopics(list) {
      let added = 0;
      for (const topic of list) {
        if (state.topics.some((t) => t.slug === topic.slug)) continue;
        state.topics.push({
          _id: `t${state.topics.length + 1}`,
          status: "available",
          useCount: 0,
          ...topic,
        });
        added += 1;
      }
      return added;
    },
    async reservedTopicFor(jobId) {
      return (
        state.topics.find(
          (t) => t.status === "reserved" && t.reservedBy === jobId,
        ) || null
      );
    },
    async reserveTopic({ jobId, focus = null }) {
      state.reserveCalls = [...(state.reserveCalls || []), focus?.id || null];
      const topic = state.topics.find(
        (t) =>
          t.status === "available" &&
          (!focus ||
            t.focus === focus.id ||
            (!t.focus && matchesGroup(focus, t))),
      );
      if (!topic) return null;
      Object.assign(topic, { status: "reserved", reservedBy: jobId });
      return { ...topic };
    },
    async recentTopics() {
      return state.topics.filter((t) => t.status === "used");
    },
    async blockTopic(id, reason) {
      const topic = state.topics.find((t) => t._id === id);
      Object.assign(topic, { status: "blocked", reservedBy: null });
      state.blocked.push({ id, reason });
    },
  };
};

// ~1200-word article that passes every SEO check for `keyword`.
export const goodArticle = (overrides = {}) => {
  const keyword = overrides.primaryKeyword || "RO water purifier";
  const para = (n) =>
    `<p>${Array.from({ length: n }, (_, i) => `Clean drinking water matters for every family and sentence ${i} explains why simply.`).join(" ")}</p>`;
  const html = [
    `<p>Choosing an ${keyword} for your Hyderabad home starts with knowing your water. ${"This guide keeps things practical and clear. ".repeat(3)}</p>`,
    `<h2>How an ${keyword} works</h2>`,
    para(25),
    "<h2>Signs you need better filtration</h2>",
    "<ul><li>High TDS</li><li>Hard water stains</li><li>Odd taste</li></ul>",
    para(25),
    "<h2>Comparing purifier types</h2>",
    para(25),
    "<h2>Maintenance tips</h2>",
    para(25),
    "<h2>FAQs</h2>",
    "<h3>How often should I service it?</h3><p>Every six months is typical.</p>",
    "<h3>Is RO needed for municipal water?</h3><p>Only when TDS is high.</p>",
    '<h2>Conclusion</h2><p>Talk to <a href="https://aquakart.co.in/products">AquaKart</a> for a free water test.</p>',
  ].join("");
  return {
    title: "RO Water Purifier Guide for Hyderabad Homes in 2026",
    slug: "ro-water-purifier-guide-hyderabad",
    primaryKeyword: keyword,
    metaDescription:
      "Pick the right RO water purifier for Hyderabad homes: TDS, hard water, running costs and maintenance explained simply, with tips from AquaKart experts.",
    summary:
      "A practical guide to choosing an RO water purifier in Hyderabad. It covers TDS, hard water and upkeep.",
    html,
    keywords: [
      "ro water purifier",
      "water purifier hyderabad",
      "tds",
      "hard water",
      "ro service",
      "ro filter",
      "best ro",
      "drinking water",
    ],
    keyphrases: [
      "best ro water purifier for home",
      "ro purifier for borewell water",
      "how to reduce tds",
      "ro service cost hyderabad",
    ],
    keyHighlights: [
      "Test TDS before buying.",
      "RO suits high TDS water.",
      "Service every six months.",
      "Check the warranty.",
    ],
    tags: ["RO", "Water Purifier", "Hyderabad", "TDS"],
    imageAlt: "Illustration of an RO water purifier in a Hyderabad kitchen",
    banner: {
      eyebrow: "Purifier guide",
      headline: "RO Water Purifier Guide for Hyderabad",
      subline: "TDS, hard water and upkeep explained simply",
      scene:
        "A modern kitchen counter with a wall-mounted water purifier and a glass of clear water",
    },
    categoryId: "c1",
    subCategoryId: "s1",
    productId: null,
    editorNote: "Check TDS ranges for Hyderabad areas.",
    ...overrides,
  };
};

// claudeJson fake: replies by schema shape (topics / article / svg).
export const fakeClaude = ({ topics, article, svg } = {}) => {
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    const shape = Object.keys(request.schema.shape);
    let data;
    if (shape.includes("topics")) data = { topics: topics ?? [] };
    else if (shape.includes("svg")) data = { svg: svg ?? SAMPLE_SVG };
    else
      data =
        typeof article === "function"
          ? article(calls.length)
          : (article ?? goodArticle());
    return {
      data,
      model: "claude-haiku-5-5",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  };
  fn.calls = calls;
  return fn;
};

export const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><rect width="1000" height="1000" fill="#E2F1F8"/><circle cx="500" cy="450" r="220" fill="#0EA5C6"/><rect x="400" y="600" width="200" height="260" rx="24" fill="#0B3B5C"/></svg>`;

export const pngOf = (color = "#0EA5C6", size = 600) =>
  sharp({
    create: { width: size, height: size, channels: 3, background: color },
  })
    .png()
    .toBuffer();

export const logoPng = () =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><rect width="600" height="200" rx="20" fill="#0B3B5C"/><circle cx="100" cy="100" r="60" fill="#0EA5C6"/></svg>`,
    ),
  )
    .png()
    .toBuffer();

export const fakeUploader = () => {
  const uploads = [];
  return {
    uploads,
    async uploadImage(buffer, { publicId }) {
      uploads.push({ publicId, bytes: buffer.length, buffer });
      return {
        public_id: publicId,
        secure_url: `https://res.cloudinary.com/demo/image/upload/${publicId}`,
      };
    },
  };
};

export { normalizeTitle };
