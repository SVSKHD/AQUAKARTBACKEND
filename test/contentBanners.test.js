import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { draftStage, writeStage } from "../src/content/channels/blog/stages.js";
import {
  bannerDraftStage,
  bannerPlanStage,
  bannerValidateStage,
  bannerWriteStage,
  blogBannerChannel,
} from "../src/content/channels/blog/bannerStages.js";
import {
  createDraftFacade,
  createLiveImageFacade,
} from "../src/content/channels/blog/deps.js";
import { CONTENT_CHANNELS } from "../src/content/channels/index.js";
import { createBannerRequests } from "../src/content/banners.js";
import { createBlogRepo } from "../src/content/channels/blog/repo.js";
import {
  createClock,
  createFakeUploader,
  createMemoryStore as createMcpStore,
  runnerFor,
  testConfig,
} from "./support/mcpFakes.js";
import {
  blogSettings,
  fakeClaude,
  fakeRepo,
} from "./support/contentBlogFakes.js";
import { createMemoryStore } from "./support/contentQueueFakes.js";

// Banners for existing image-less drafts: Claude writes the banner, the
// usual image/brand steps make it, and it is attached to the draft. The
// blog itself is never rewritten, deleted or published.

const NOW = Date.parse("2026-12-06T13:00:00.000Z");

const bannerWebp = () =>
  sharp({
    create: { width: 1920, height: 1080, channels: 3, background: "#E2F1F8" },
  })
    .webp({ quality: 80 })
    .toBuffer();

const setupTools = () => {
  const clock = createClock();
  const store = createMcpStore(clock);
  const tools = createBlogTools({
    store,
    uploader: createFakeUploader(),
    runOperation: runnerFor(store, clock),
    config: testConfig(),
    now: clock.now,
    audit: async () => {},
  });
  const guarded = new Proxy(tools, {
    get(target, prop) {
      if (prop === "publishBlog" || prop === "deleteBlog")
        throw new Error(`${String(prop)} must never be used`);
      return target[prop];
    },
  });
  return {
    store,
    drafts: createDraftFacade(guarded),
    liveImages: createLiveImageFacade(guarded),
  };
};

const bannerRepo = (store) => ({
  async loadBlogForBanner(blogId) {
    return store.blogs.find((b) => String(b._id) === String(blogId)) || null;
  },
});

// An existing draft without a title image, made with the real blog tools.
const imagelessDraft = async (store, drafts) => {
  const repo = fakeRepo();
  const plan = {
    topicId: "t1",
    title: "RO guide",
    keyword: "RO water purifier",
    avoidTitles: [],
  };
  const write = await writeStage({
    outputs: { plan },
    settings: blogSettings(),
    deps: { clock: () => NOW, repo, claudeJson: fakeClaude() },
  });
  Object.assign(write.output.blog, {
    category: null,
    subCategory: null,
    product: null,
  });
  await draftStage({
    job: { _id: "seed", key: "seed", attempts: 0 },
    outputs: {
      plan,
      write: write.output,
      brand: {
        url: "https://res.cloudinary.com/demo/seed.webp",
        sha256: "b".repeat(64),
      },
    },
    deps: {
      drafts,
      repo: {
        uniqueSlug: async (s) => s,
        markTopicUsed: async () => {},
        isOurDraft: async () => false,
        deleteDraft: async () => false,
      },
      download: async () => bannerWebp(),
    },
  });
  const blog = store.blogs[0];
  blog.titleImages = [];
  return blog;
};

const BANNER = {
  eyebrow: "Water purifier guide",
  headline: "RO purifier guide for Indian homes",
  subline: "Pick the right purifier for your water and budget",
  scene:
    "A modern RO water purifier on a kitchen counter with a glass of clean water and soft morning light",
};

test("the banner channel is registered next to the blog channel", () => {
  assert.equal(CONTENT_CHANNELS.blog_banner, blogBannerChannel);
  assert.deepEqual(Object.keys(blogBannerChannel.stages), [
    "plan",
    "write",
    "image",
    "brand",
    "validate",
    "draft",
  ]);
});

test("plan stops for good on a live blog or one that already has an image", async () => {
  const id = "a".repeat(24);
  const repo = (blog) => ({ loadBlogForBanner: async () => blog });
  const job = { blog: id };
  await assert.rejects(
    bannerPlanStage({
      job,
      deps: { repo: repo({ title: "x", status: "published" }) },
    }),
    (e) => e.code === "NOT_A_DRAFT" && e.retryable === false,
  );
  await assert.rejects(
    bannerPlanStage({
      job,
      deps: {
        repo: repo({ title: "x", status: "draft", titleImages: [{ id: "i" }] }),
      },
    }),
    (e) => e.code === "ALREADY_HAS_IMAGE" && e.retryable === false,
  );
  await assert.rejects(
    bannerPlanStage({ job, deps: { repo: repo(null) } }),
    (e) => e.code === "BLOG_NOT_FOUND",
  );
  const ok = await bannerPlanStage({
    job,
    deps: {
      repo: repo({
        title: "Hard water guide",
        slug: "hard-water",
        status: "draft",
        description: "<p>Hard   water <b>is</b> common.</p>",
      }),
    },
  });
  assert.equal(ok.output.excerpt, "Hard water is common.");
});

test("write asks Claude only for banner text, shaped for the image and brand steps", async () => {
  const calls = [];
  const claudeJson = async (args) => {
    calls.push(args);
    return {
      data: { imageAlt: "An RO purifier in an Indian kitchen", banner: BANNER },
      model: "claude-haiku-5-5",
      usage: {},
    };
  };
  const result = await bannerWriteStage({
    outputs: {
      plan: { title: "RO guide", slug: "ro-guide", excerpt: "Intro text" },
    },
    deps: { claudeJson },
  });
  assert.match(calls[0].prompt, /Do not change or rewrite the article/);
  assert.match(calls[0].prompt, /Intro text/);
  assert.equal(result.output.banner.scene, BANNER.scene);
  assert.equal(
    result.output.blog.titleImageAlt,
    "An RO purifier in an Indian kitchen",
  );
});

test("draft attaches the banner to the existing draft and changes nothing else", async () => {
  const { store, drafts } = setupTools();
  const blog = await imagelessDraft(store, drafts);
  const before = {
    title: blog.title,
    description: blog.description,
    status: blog.status,
  };
  const job = { key: "2026-12-06:banner-x", blog: blog._id, attempts: 0 };
  const outputs = {
    write: {
      blog: { title: blog.title, titleImageAlt: "An RO purifier" },
      banner: BANNER,
    },
    brand: {
      url: "https://res.cloudinary.com/demo/banner.webp",
      sha256: "c".repeat(64),
      width: 1920,
      height: 1080,
      layout: { logoZone: {} },
    },
  };
  const deps = {
    drafts,
    repo: bannerRepo(store),
    download: async () => bannerWebp(),
  };

  await bannerValidateStage({ job, outputs, deps });
  const result = await bannerDraftStage({ job, outputs, deps });

  assert.equal(store.blogs.length, 1);
  assert.equal(blog.titleImages.length, 1);
  assert.equal(blog.titleImageAlt, "An RO purifier");
  assert.deepEqual(
    { title: blog.title, description: blog.description, status: blog.status },
    before,
  );
  assert.equal(result.output.status, "draft");

  // Once it has an image, a second run stops instead of replacing it.
  await assert.rejects(
    bannerDraftStage({ job, outputs, deps }),
    (e) => e.code === "ALREADY_HAS_IMAGE",
  );
});

test("banner requests queue one job per image-less draft and skip the rest", async () => {
  const id = (n) => String(n).repeat(24);
  const blogs = {
    [id(1)]: { _id: id(1), title: "A", status: "draft", titleImages: [] },
    [id(2)]: { _id: id(2), title: "B", status: "published", titleImages: [] },
    [id(3)]: {
      _id: id(3),
      title: "C",
      status: "draft",
      titleImages: [{ id: "x" }],
    },
  };
  const store = createMemoryStore();
  const runs = [];
  const requests = createBannerRequests({
    Job: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
    repo: { loadBlogForBanner: async (blogId) => blogs[blogId] || null },
    store,
    settingsService: {
      getContentSettings: async () => ({
        enabled: true,
        timezone: "Asia/Kolkata",
      }),
    },
    runScheduledJob: async (key) => {
      runs.push(key);
      return { started: true };
    },
    clock: () => NOW,
  });
  const result = await requests.request([id(1), id(2), id(3), id(4), id(1)]);
  assert.deepEqual(
    result.queued.map((q) => q.blogId),
    [id(1)],
  );
  assert.deepEqual(
    result.skipped.map((s) => s.reason),
    ["is_published", "has_image", "not_found"],
  );
  const job = store.jobs[0];
  assert.equal(job.kind, "banner");
  assert.equal(job.channel, "blog_banner");
  assert.equal(String(job.blog), id(1));
  assert.deepEqual(runs, ["content-automation"]);

  // Asking again the same day does not queue a second job.
  const again = await requests.request([id(1)]);
  assert.equal(again.queued.length, 0);
  assert.equal(store.jobs.length, 1);

  await assert.rejects(
    requests.request(["nope"]),
    (e) => e.code === "INVALID_BLOG_IDS",
  );
});

test("banner requests need automation on", async () => {
  const requests = createBannerRequests({
    repo: {},
    store: createMemoryStore(),
    settingsService: { getContentSettings: async () => ({ enabled: false }) },
  });
  await assert.rejects(
    requests.request(["a".repeat(24)]),
    (e) => e.code === "AUTOMATION_OFF",
  );
});

test("the real repo finds a draft by its id (ids contain digits)", async () => {
  // Production 2026-12-06: the id check rejected every real id, so every
  // draft was reported "not_found".
  const asked = [];
  const Blog = {
    findById: (id) => {
      asked.push(id);
      return {
        select: () => ({
          lean: async () => ({ _id: id, title: "Hard water", status: "draft" }),
        }),
      };
    },
  };
  const repo = createBlogRepo({ Blog });
  const blog = await repo.loadBlogForBanner("6b14c8b142d8aabb3e5ed818");
  assert.equal(blog.title, "Hard water");
  assert.deepEqual(asked, ["6b14c8b142d8aabb3e5ed818"]);
  assert.equal(await repo.loadBlogForBanner("not-an-id"), null);
  assert.equal(asked.length, 1);
});

test("a live blog gets a banner only when staff chose it, and stays live and unchanged", async () => {
  const { store, drafts, liveImages } = setupTools();
  const blog = await imagelessDraft(store, drafts);
  blog.status = "published";
  const before = { title: blog.title, description: blog.description };
  const outputs = {
    write: {
      blog: { title: blog.title, titleImageAlt: "A purifier" },
      banner: BANNER,
    },
    brand: {
      url: "https://res.cloudinary.com/demo/live.webp",
      sha256: "d".repeat(64),
      width: 1920,
      height: 1080,
      layout: { logoZone: {} },
    },
  };
  const deps = {
    drafts,
    liveImages,
    repo: bannerRepo(store),
    download: async () => bannerWebp(),
  };

  // Not chosen from the Published list: refused, nothing changes.
  await assert.rejects(
    bannerDraftStage({
      job: { key: "k1", blog: blog._id, attempts: 0 },
      outputs,
      deps,
    }),
    (e) => e.code === "NOT_A_DRAFT" && e.retryable === false,
  );
  assert.equal(blog.titleImages.length, 0);

  // Chosen: attached through the live-image client; still published.
  const result = await bannerDraftStage({
    job: { key: "k2", blog: blog._id, attempts: 0, liveBlog: true },
    outputs,
    deps,
  });
  assert.equal(result.output.status, "published");
  assert.equal(blog.status, "published");
  assert.equal(blog.titleImages.length, 1);
  assert.deepEqual(
    { title: blog.title, description: blog.description },
    before,
  );
});

test("the live-image client can only upload, attach and read", () => {
  const { liveImages } = setupTools();
  assert.deepEqual(Object.keys(liveImages).sort(), [
    "attachBanner",
    "getDraft",
    "uploadBanner",
  ]);
  assert.ok(Object.isFrozen(liveImages));
});

test("published blogs are queued only with allowPublished; a missing status counts as published", async () => {
  const id = (n) => String(n).repeat(24);
  const blogs = {
    [id(1)]: {
      _id: id(1),
      title: "Live",
      status: "published",
      titleImages: [],
    },
    [id(2)]: { _id: id(2), title: "Old live", titleImages: [] },
    [id(3)]: { _id: id(3), title: "Draft", status: "draft", titleImages: [] },
  };
  const store = createMemoryStore();
  const requests = createBannerRequests({
    Job: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
    repo: { loadBlogForBanner: async (blogId) => blogs[blogId] || null },
    store,
    settingsService: {
      getContentSettings: async () => ({
        enabled: true,
        timezone: "Asia/Kolkata",
      }),
    },
    runScheduledJob: async () => ({ started: true }),
    clock: () => NOW,
  });
  const plain = await requests.request([id(1), id(2), id(3)]);
  assert.deepEqual(
    plain.queued.map((q) => q.blogId),
    [id(3)],
  );
  assert.deepEqual(
    plain.skipped.map((s) => s.reason),
    ["is_published", "is_published"],
  );
  assert.equal(store.jobs[0].liveBlog, false);

  const live = await requests.request([id(1), id(2)], { allowPublished: true });
  assert.deepEqual(
    live.queued.map((q) => [q.blogId, q.live]),
    [
      [id(1), true],
      [id(2), true],
    ],
  );
  assert.ok(store.jobs.filter((j) => j.liveBlog).length === 2);
});

test("the repo lists published blogs including ones without a status", async () => {
  const seen = [];
  const Blog = {
    find: (filter) => {
      seen.push(filter);
      return {
        select: () => ({
          sort: () => ({
            skip: () => ({ limit: () => ({ lean: async () => [] }) }),
          }),
        }),
      };
    },
    countDocuments: async () => 0,
  };
  const repo = createBlogRepo({ Blog });
  await repo.listImagelessBlogs({ status: "published" });
  // null also matches blogs saved before the status field existed.
  assert.deepEqual(seen[0].$and[1], {
    status: { $in: ["published", null] },
  });
  await repo.listImagelessDrafts();
  assert.deepEqual(seen[1].$and[1], { status: "draft" });
});
