import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  cosine,
  findSimilar,
  jaccard,
  trigrams,
} from "../src/content/lib/dedupe.js";
import { sanitizeSvg } from "../src/content/lib/svg.js";
import {
  BANNER,
  checkFonts,
  computeLayout,
  intersects,
  renderBanner,
} from "../src/content/lib/banner.js";
import { coversKeyword, seoChecks } from "../src/content/channels/blog/seo.js";
import {
  brandStage,
  imageStage,
  planStage,
  validateStage,
  writeStage,
} from "../src/content/channels/blog/stages.js";
import { createClaudeJson } from "../src/content/providers/claude.js";
import { geminiImage } from "../src/content/providers/images.js";
import { articleSchema } from "../src/content/channels/blog/prompts.js";
import { blogChannel } from "../src/content/channels/blog/index.js";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import {
  DEDUPE,
  SAMPLE_SVG,
  blogSettings,
  fakeClaude,
  fakeRepo,
  fakeUploader,
  goodArticle,
  logoPng,
  pngOf,
} from "./support/contentBlogFakes.js";
import { createMemoryStore, quietLog } from "./support/contentQueueFakes.js";

const NOW = Date.parse("2026-12-05T04:00:00.000Z");
const JOB = { _id: "job1", key: "2026-12-05:afternoon" };

const baseDeps = (extra = {}) => ({
  clock: () => NOW,
  repo: fakeRepo(),
  claudeJson: fakeClaude(),
  uploader: fakeUploader(),
  checkFonts: async () => ({
    ok: true,
    missing: [],
    fontconfig: { available: false },
  }),
  download: async () => pngOf(),
  loadLogo: async () => logoPng(),
  ...extra,
});

// ---- duplicate checks ----------------------------------------------------

test("trigram and embedding similarity flag near-duplicates", () => {
  const entries = [
    {
      title: "Best RO Water Purifier for Hard Water in Hyderabad",
      slug: "best-ro-hyderabad",
    },
    {
      title: "How to Clean a Water Softener",
      slug: "clean-softener",
      embedding: [1, 0, 0],
      embeddingModel: DEDUPE.embeddingModel,
    },
  ];
  const near = findSimilar(
    { title: "Best RO Water Purifiers for Hard Water in Hyderabad Homes" },
    entries,
    DEDUPE,
  );
  assert.equal(near.duplicate, true);
  assert.equal(near.reason, "title");
  const far = findSimilar(
    { title: "UV vs UF purifier explained", slug: "best-ro-hyderabad" },
    entries,
    DEDUPE,
  );
  assert.equal(far.duplicate, false);
  assert.equal(far.slugTaken, true);
  const semantic = findSimilar(
    { title: "Descaling your softener at home", embedding: [0.99, 0.05, 0] },
    entries,
    DEDUPE,
  );
  assert.equal(semantic.reason, "embedding");
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(jaccard(trigrams("abc"), trigrams("xyz")), 0);
});

// ---- SVG sanitizing --------------------------------------------------------

test("SVG sanitizer keeps shapes and strips text, scripts and links", () => {
  const dirty = `Here you go:
<svg viewBox="0 0 10 10" onload="alert(1)"><script>alert(1)</script><style>*{}</style>
<text x="1" y="1">AquaKart</text><foreignObject><div>x</div></foreignObject>
<image href="https://evil.example/x.png"/><a href="javascript:1"><rect width="1" height="1"/></a>
<circle cx="5" cy="5" r="4" fill="url(https://evil.example/#x)" style="fill:red"/>
<rect width="10" height="10" fill="url(#g)"/><path d="M0 0L5 5" stroke="#000"/></svg> thanks`;
  const clean = sanitizeSvg(dirty);
  assert.match(
    clean,
    /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 10 10">/,
  );
  assert.doesNotMatch(
    clean,
    /script|style|onload|<text|AquaKart|foreignObject|<image|href|evil|javascript/i,
  );
  assert.match(clean, /<circle cx="5" cy="5" r="4"\/>/);
  assert.match(clean, /fill="url\(#g\)"/);
  assert.throws(() => sanitizeSvg("<svg><rect/></svg>"), /drawable|viewBox/);
  assert.throws(() => sanitizeSvg("no svg here"), /No <svg>/);
});

// ---- SEO checks --------------------------------------------------------------

test("SEO checks pass a well-formed article and catch problems", () => {
  const article = goodArticle();
  const blog = {
    title: article.title,
    slug: article.slug,
    shortDescription: article.metaDescription,
    description: article.html,
    keywords: article.keywords.join(", "),
    tags: article.tags,
    titleImageAlt: article.imageAlt,
    brand: "Aquakart",
    status: "draft",
  };
  const good = seoChecks(blog, article.primaryKeyword);
  assert.deepEqual(
    good.checks.filter((c) => !c.ok),
    [],
  );

  const bad = seoChecks(
    {
      ...blog,
      status: "published",
      description: `<h1>x</h1>${blog.description.replace(/<h2>FAQs<\/h2>/, "<h2>Questions</h2>")}<a href="https://other.example">x</a>`,
    },
    article.primaryKeyword,
  );
  assert.deepEqual(
    bad.checks
      .filter((c) => !c.ok)
      .map((c) => c.id)
      .sort(),
    ["faq_section", "no_external_links", "no_h1", "status_draft"],
  );
  assert.equal(coversKeyword("Best RO purifiers", "ro purifier"), true);
  assert.equal(coversKeyword("Water softener care", "ro purifier"), false);
});

// ---- banner ------------------------------------------------------------------

test("banner layout keeps text and illustration out of the logo zone", () => {
  const layout = computeLayout({
    logoWidth: 307,
    logoHeight: 120,
    clearSpaceRatio: 0.25,
  });
  assert.equal(layout.clear, 30);
  assert.equal(intersects(layout.logoZone, layout.text), false);
  assert.equal(intersects(layout.logoZone, layout.art), false);
  assert.equal(intersects(layout.text, layout.art), false);
  // A tall logo with full clear space pushes the logo inward, still valid.
  const tall = computeLayout({
    logoWidth: 307,
    logoHeight: 307,
    clearSpaceRatio: 0.3,
  });
  assert.ok(tall.logoZone.x >= 0 && tall.logoZone.y >= 0);
  assert.throws(
    () =>
      computeLayout({ logoWidth: 384, logoHeight: 384, clearSpaceRatio: 1 }),
    /layout invalid/i,
  );
});

test("renders a 1920x1080 WebP banner with the real logo file", async () => {
  const result = await renderBanner({
    illustration: await pngOf("#7DD3FC", 800),
    logo: await logoPng(),
    eyebrow: "Purifier guide",
    headline: "RO Water Purifier Guide for Hyderabad Homes",
    subline: "TDS, hard water and upkeep explained simply",
    widthPercent: 16,
    clearSpaceRatio: 0.25,
  });
  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.format, "webp");
  assert.equal(meta.width, BANNER.width);
  assert.equal(meta.height, BANNER.height);
  assert.equal(result.layout.logo.width, Math.round(1920 * 0.16));
  for (const box of [...result.layout.text, result.layout.art])
    assert.equal(intersects(box, result.layout.logoZone), false);
  await assert.rejects(
    renderBanner({
      illustration: await pngOf(),
      logo: await logoPng(),
      headline: "Very long headline ".repeat(30),
      widthPercent: 16,
      clearSpaceRatio: 0.25,
    }),
    { code: "TEXT_OVERFLOW" },
  );
});

test("font check finds the bundled fonts and tolerates a missing fc-list", async () => {
  const result = await checkFonts({
    execFileImpl: (_cmd, _args, _opts, callback) =>
      callback(new Error("ENOENT")),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.fontconfig, { available: false });
  const listed = await checkFonts({
    execFileImpl: (_cmd, _args, _opts, callback) =>
      callback(null, "Inter\nPlayfair Display\n"),
  });
  assert.deepEqual(listed.fontconfig, {
    available: true,
    playfair: true,
    inter: true,
  });
});

// ---- plan --------------------------------------------------------------------

test("plan generates topics when the pool is empty and skips duplicates", async () => {
  const repo = fakeRepo({
    blogs: [
      {
        title: "Best RO Water Purifier for Hard Water in Hyderabad",
        slug: "best-ro",
      },
    ],
  });
  const claudeJson = fakeClaude({
    topics: [
      {
        title: "Best RO Water Purifiers for Hard Water in Hyderabad",
        primaryKeyword: "ro purifier hyderabad",
        cluster: "RO",
        searchIntent: "commercial",
      },
      {
        title: "How Often Should You Change RO Filters",
        primaryKeyword: "ro filter change",
        cluster: "Maintenance",
        searchIntent: "informational",
      },
      {
        title: "Water Softener vs RO for Borewell Water",
        primaryKeyword: "softener vs ro",
        cluster: "Softeners",
        searchIntent: "commercial",
      },
      {
        title: "What TDS Level Is Safe for Drinking Water",
        primaryKeyword: "safe tds level",
        cluster: "Water quality",
        searchIntent: "informational",
      },
    ],
  });
  const result = await planStage({
    job: JOB,
    settings: blogSettings(),
    deps: baseDeps({ repo, claudeJson }),
  });
  assert.equal(claudeJson.calls.length, 1);
  assert.equal(claudeJson.calls[0].effort, "low");
  assert.equal(
    repo.state.topics.length,
    3,
    "the duplicate topic was not stored",
  );
  assert.equal(result.output.title, "How Often Should You Change RO Filters");
  assert.equal(result.job.topic, result.output.topicId);
  assert.ok(
    result.output.avoidTitles.includes(
      "Best RO Water Purifier for Hard Water in Hyderabad",
    ),
  );

  // Idempotent: a re-run keeps the same reserved topic.
  const again = await planStage({
    job: JOB,
    settings: blogSettings(),
    deps: baseDeps({ repo, claudeJson }),
  });
  assert.equal(again.output.topicId, result.output.topicId);
  assert.equal(claudeJson.calls.length, 1);
});

test("plan blocks a pooled topic that became a duplicate", async () => {
  const repo = fakeRepo({
    blogs: [
      {
        title: "How to Clean a Water Softener at Home",
        slug: "clean-softener",
      },
    ],
    topics: [
      {
        title: "How to Clean Your Water Softener at Home",
        keyword: "clean softener",
        slug: "clean",
      },
      {
        title: "UV Purifier Lamp Replacement Guide",
        keyword: "uv lamp",
        slug: "uv-lamp",
      },
    ],
  });
  const result = await planStage({
    job: JOB,
    settings: blogSettings(),
    deps: baseDeps({ repo }),
  });
  assert.equal(result.output.title, "UV Purifier Lamp Replacement Guide");
  assert.equal(repo.state.blocked.length, 1);
});

// ---- write -------------------------------------------------------------------

const PLAN = {
  plan: {
    topicId: "t1",
    title: "RO purifier guide",
    keyword: "RO water purifier",
    avoidTitles: [],
  },
};

test("write produces an SEO-checked draft payload in the blog format", async () => {
  const claudeJson = fakeClaude();
  const result = await writeStage({
    outputs: PLAN,
    settings: blogSettings(),
    deps: baseDeps({ claudeJson }),
  });
  const { blog } = result.output;
  assert.equal(blog.status, "draft");
  assert.equal(blog.generatedBy, "ai");
  assert.equal(blog.brand, "Aquakart");
  assert.equal(String(blog.category), "c1");
  assert.equal(blog.titleImageAlt, goodArticle().imageAlt);
  assert.deepEqual(blog.titleImages, []);
  assert.ok(result.output.wordCount >= 1000);
  assert.equal(claudeJson.calls[0].schema, articleSchema);
  assert.equal(claudeJson.calls[0].timeoutMs, 150000);
  assert.match(
    claudeJson.calls[0].prompt,
    /Primary keyword: RO water purifier/,
  );
});

test("write rejects duplicates and makes a taken slug unique", async () => {
  const dupRepo = fakeRepo({
    blogs: [
      { title: "RO Water Purifier Guide for Hyderabad Homes", slug: "other" },
    ],
  });
  await assert.rejects(
    writeStage({
      outputs: PLAN,
      settings: blogSettings(),
      deps: baseDeps({ repo: dupRepo }),
    }),
    { code: "DUPLICATE", retryable: true },
  );
  const slugRepo = fakeRepo({
    blogs: [
      {
        title: "Unrelated softener story",
        slug: "ro-water-purifier-guide-hyderabad",
      },
    ],
  });
  const result = await writeStage({
    outputs: PLAN,
    settings: blogSettings(),
    deps: baseDeps({ repo: slugRepo }),
  });
  assert.equal(result.output.blog.slug, "ro-water-purifier-guide-hyderabad-2");
});

test("write fails an article that misses SEO rules so the step retries", async () => {
  const claudeJson = fakeClaude({
    article: goodArticle({
      html: goodArticle().html.replace("<h2>FAQs</h2>", "<h2>More</h2>"),
    }),
  });
  await assert.rejects(
    writeStage({
      outputs: PLAN,
      settings: blogSettings(),
      deps: baseDeps({ claudeJson }),
    }),
    { code: "SEO_CHECK_FAILED", retryable: true },
  );
});

// ---- image -------------------------------------------------------------------

const WRITTEN = { ...PLAN, write: { banner: goodArticle().banner } };

test("image falls back through the providers in order, then to SVG", async () => {
  const order = [];
  const images = {
    cloudflare: async () => {
      order.push("cloudflare");
      throw Object.assign(new Error("down"), { code: "PROVIDER_ERROR" });
    },
    gemini: async ({ prompt }) => {
      order.push("gemini");
      assert.match(prompt, /no text, no letters/);
      return {
        buffer: await pngOf("#0EA5C6", 512),
        mimeType: "image/png",
        provider: "gemini",
        model: "g",
      };
    },
  };
  const uploader = fakeUploader();
  const result = await imageStage({
    outputs: WRITTEN,
    settings: blogSettings({ mode: "illustration" }),
    deps: baseDeps({ images, uploader }),
  });
  assert.deepEqual(order, ["cloudflare", "gemini"]);
  assert.equal(result.output.provider, "gemini");
  assert.equal(result.output.tried[0].provider, "cloudflare");
  assert.equal(result.asset.kind, "raw");
  assert.match(
    uploader.uploads[0].publicId,
    /^aquakart\/content\/raw\/[0-9a-f]{32}$/,
  );
  assert.equal(
    (await sharp(uploader.uploads[0].buffer).metadata()).width,
    1024,
  );

  const failing = { cloudflare: images.cloudflare, gemini: images.cloudflare };
  const claudeJson = fakeClaude();
  const svg = await imageStage({
    outputs: WRITTEN,
    settings: blogSettings({ mode: "illustration" }),
    deps: baseDeps({ images: failing, claudeJson }),
  });
  assert.equal(svg.output.provider, "svg");
  assert.equal(svg.output.tried.length, 2);
  assert.match(claudeJson.calls[0].prompt, /No text, letters, numbers, logos/);
});

test("svg mode draws with Claude and sanitizes before rasterizing", async () => {
  const claudeJson = fakeClaude({
    svg: SAMPLE_SVG.replace(
      "</svg>",
      "<text>Logo</text><script>x()</script></svg>",
    ),
  });
  const uploader = fakeUploader();
  const result = await imageStage({
    outputs: WRITTEN,
    settings: blogSettings(),
    deps: baseDeps({ claudeJson, uploader }),
  });
  assert.equal(result.output.provider, "svg");
  assert.equal(uploader.uploads.length, 1);
  // Same picture -> same public id (idempotent re-upload).
  const again = await imageStage({
    outputs: WRITTEN,
    settings: blogSettings(),
    deps: baseDeps({ claudeJson, uploader }),
  });
  assert.equal(again.output.publicId, result.output.publicId);
});

// ---- brand and validate --------------------------------------------------------

test("brand composes the banner and stores it; missing fonts fail at once", async () => {
  const uploader = fakeUploader();
  const outputs = {
    ...WRITTEN,
    image: { url: "https://res.cloudinary.com/demo/raw.png", provider: "svg" },
  };
  const result = await brandStage({
    outputs,
    settings: blogSettings(),
    deps: baseDeps({ uploader }),
  });
  assert.equal(result.output.width, 1920);
  assert.equal(result.asset.mimeType, "image/webp");
  assert.match(result.output.publicId, /^aquakart\/content\/banner\//);
  assert.equal(
    (await sharp(uploader.uploads[0].buffer).metadata()).format,
    "webp",
  );

  await assert.rejects(
    brandStage({
      outputs,
      settings: blogSettings(),
      deps: baseDeps({
        checkFonts: async () => ({ ok: false, missing: ["x.ttf"] }),
      }),
    }),
    { code: "FONTS_MISSING", retryable: false },
  );
});

test("validate passes a complete job and blocks a bad banner", async () => {
  const written = await writeStage({
    outputs: PLAN,
    settings: blogSettings(),
    deps: baseDeps(),
  });
  const brand = {
    url: "https://res.cloudinary.com/demo/b.webp",
    width: 1920,
    height: 1080,
    layout: { logoZone: {} },
  };
  const ok = await validateStage({
    outputs: { ...PLAN, write: written.output, brand },
  });
  assert.equal(ok.output.ok, true);
  await assert.rejects(
    validateStage({
      outputs: {
        ...PLAN,
        write: written.output,
        brand: { ...brand, width: 1200 },
      },
    }),
    { code: "VALIDATION_FAILED", retryable: false },
  );
});

// ---- providers -------------------------------------------------------------------

test("Claude JSON call uses structured output, effort and no SDK retries", async () => {
  const seen = {};
  const clientFactory = (apiKey, options) => {
    Object.assign(seen, { apiKey, options });
    return {
      messages: {
        parse: async (body, requestOptions) => {
          Object.assign(seen, { body, requestOptions });
          return {
            stop_reason: "end_turn",
            parsed_output: { ok: true },
            usage: { input_tokens: 3, output_tokens: 4 },
          };
        },
      },
    };
  };
  const secrets = {
    anthropic_api_key: "sk-test-key-123456789012",
    anthropic_model: "claude-haiku-5-5",
  };
  const claudeJson = createClaudeJson({
    getSecret: async (n) => secrets[n],
    clientFactory,
  });
  const controller = new AbortController();
  const { data, model } = await claudeJson({
    system: "s",
    prompt: "p",
    schema: articleSchema.pick({ title: true }),
    effort: "low",
    signal: controller.signal,
  });
  assert.deepEqual(data, { ok: true });
  assert.equal(model, "claude-haiku-5-5");
  assert.equal(seen.options.maxRetries, 0);
  assert.equal(seen.body.output_config.effort, "low");
  assert.equal(seen.body.output_config.format.type, "json_schema");
  assert.equal(seen.requestOptions.signal, controller.signal);

  const refusing = createClaudeJson({
    getSecret: async (n) => secrets[n],
    clientFactory: () => ({
      messages: { parse: async () => ({ stop_reason: "refusal" }) },
    }),
  });
  await assert.rejects(refusing({ prompt: "p", schema: articleSchema }), {
    code: "REFUSAL",
  });
  const missing = createClaudeJson({
    getSecret: async () => null,
    clientFactory,
  });
  await assert.rejects(missing({ prompt: "p", schema: articleSchema }), {
    code: "NOT_CONFIGURED",
    retryable: false,
  });
});

test("Gemini image call sends the key in a header and decodes the image", async () => {
  const png = await pngOf();
  let request;
  const fetchImpl = async (url, opts) => {
    request = { url, opts };
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: png.toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  };
  const result = await geminiImage({
    getSecret: async () => "g-key",
    model: "gemini-2.5-flash-image",
    prompt: "x",
    fetchImpl,
  });
  assert.equal(result.buffer.equals(png), true);
  assert.equal(request.opts.headers["x-goog-api-key"], "g-key");
  assert.doesNotMatch(request.url, /g-key/);
  assert.deepEqual(
    JSON.parse(request.opts.body).generationConfig.responseModalities,
    ["IMAGE"],
  );
});

// ---- end to end (fakes) ----------------------------------------------------------

test("a slot job runs from plan to an unpublished draft with the real blog stages", async () => {
  const store = createMemoryStore();
  const repo = fakeRepo({
    topics: [
      {
        title: "RO purifier guide",
        keyword: "RO water purifier",
        slug: "ro-guide",
      },
    ],
  });
  const created = [];
  Object.assign(repo, {
    markTopicUsed: async () => {},
    deleteDraft: async () => true,
    isOurDraft: async () => false,
  });
  const drafts = {
    uploadBanner: async () => ({
      media: { mediaId: "m1", publicId: "Blogs/mcp_x" },
    }),
    createDraft: async (args) => {
      created.push(args);
      return { blog: { blogId: "b1" } };
    },
    attachBanner: async () => ({}),
    getDraft: async () => ({
      blog: {
        status: "draft",
        title: created[0].title,
        slug: created[0].slug,
        wordCount: 1200,
        titleImages: [
          {
            id: "Blogs/mcp_x",
            secure_url: "https://res.cloudinary.com/x.webp",
          },
        ],
      },
    }),
  };
  const deps = baseDeps({ repo, drafts });
  const settings = blogSettings();
  const dispatcher = createContentDispatcher({
    store,
    settingsService: { getContentSettings: async () => settings },
    channels: { blog: blogChannel },
    owner: "me",
    clock: () => NOW,
    deps,
    log: quietLog,
  });
  const result = await dispatcher.run();
  const job = store.jobs.find((j) => j.key === "2026-12-05:afternoon");
  assert.equal(job.status, "drafted");
  assert.equal(job.blog, "b1");
  assert.deepEqual(result.processed[0], {
    key: "2026-12-05:afternoon",
    from: "planned",
    status: "drafted",
    outcome: "done",
  });
  assert.equal(created.length, 1);
  assert.equal(
    "status" in created[0],
    false,
    "the pipeline never sets a status",
  );
  assert.deepEqual([...store.assets.keys()].sort(), [
    `${job._id}:branded`,
    `${job._id}:raw`,
  ]);
  assert.equal(deps.uploader.uploads.length, 2);
  assert.equal(String(job.topic), "t1");
});
