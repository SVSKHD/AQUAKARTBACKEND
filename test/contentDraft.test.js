import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { draftStage, writeStage } from "../src/content/channels/blog/stages.js";
import { createDraftFacade } from "../src/content/channels/blog/deps.js";
import { CONTENT_CLIENT_ID } from "../src/content/channels/blog/repo.js";
import { createContentAlerts, draftLink } from "../src/content/alerts.js";
import { createContentBoard, jobView } from "../src/content/board.js";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import {
  createClock,
  createFakeUploader,
  createMemoryStore as createMcpStore,
  runnerFor,
  testConfig,
} from "./support/mcpFakes.js";
import { blogSettings, fakeRepo } from "./support/contentBlogFakes.js";
import {
  createMemoryStore,
  fixedSettings,
  okStages,
  quietLog,
} from "./support/contentQueueFakes.js";

const NOW = Date.parse("2026-12-05T04:00:00.000Z");
const JOB = { _id: "job1", key: "2026-12-05:afternoon", attempts: 0 };

const bannerWebp = () =>
  sharp({
    create: { width: 1920, height: 1080, channels: 3, background: "#E2F1F8" },
  })
    .webp({ quality: 80 })
    .toBuffer();

// Real blog tools (in-memory store) behind the pipeline's draft facade.
// publishBlog is booby-trapped: any call fails the test.
const setupTools = () => {
  const clock = createClock();
  const store = createMcpStore(clock);
  const uploader = createFakeUploader();
  const tools = createBlogTools({
    store,
    uploader,
    runOperation: runnerFor(store, clock),
    config: testConfig(),
    now: clock.now,
    audit: async () => {},
  });
  const guarded = new Proxy(tools, {
    get(target, prop) {
      if (prop === "publishBlog")
        throw new Error("publishBlog must never be used");
      return target[prop];
    },
  });
  return { store, uploader, drafts: createDraftFacade(guarded) };
};

const draftRepo = (store, overrides = {}) => {
  const used = [];
  const deleted = [];
  return {
    used,
    deleted,
    async uniqueSlug(slug) {
      return slug;
    },
    async markTopicUsed(id) {
      used.push(id);
    },
    async isOurDraft(blogId) {
      const blog = store.blogs.find((b) => String(b._id) === String(blogId));
      return Boolean(
        blog &&
        blog.status === "draft" &&
        blog.integration?.clientId === CONTENT_CLIENT_ID,
      );
    },
    async deleteDraft(blogId) {
      deleted.push(String(blogId));
      const index = store.blogs.findIndex(
        (b) => String(b._id) === String(blogId) && b.status === "draft",
      );
      if (index >= 0) store.blogs.splice(index, 1);
      return index >= 0;
    },
    ...overrides,
  };
};

const writtenOutputs = async () => {
  const deps = {
    clock: () => NOW,
    repo: fakeRepo(),
    claudeJson: (await import("./support/contentBlogFakes.js")).fakeClaude(),
  };
  const plan = {
    topicId: "t1",
    title: "RO purifier guide",
    keyword: "RO water purifier",
    avoidTitles: [],
  };
  const write = await writeStage({
    outputs: { plan },
    settings: blogSettings(),
    deps,
  });
  // Category ids from the fake catalogue are not real ObjectIds.
  Object.assign(write.output.blog, {
    category: null,
    subCategory: null,
    product: null,
  });
  return {
    plan,
    write: write.output,
    brand: {
      url: "https://res.cloudinary.com/demo/banner.webp",
      sha256: "a".repeat(64),
      width: 1920,
      height: 1080,
    },
  };
};

test("draft step creates an unpublished draft with the banner, through the blog tools", async () => {
  const { store, drafts } = setupTools();
  const repo = draftRepo(store);
  const outputs = await writtenOutputs();
  const banner = await bannerWebp();
  const result = await draftStage({
    job: JOB,
    outputs,
    deps: { drafts, repo, download: async () => banner },
  });

  assert.equal(store.blogs.length, 1);
  const blog = store.blogs[0];
  assert.equal(blog.status, "draft");
  assert.equal(blog.title, outputs.write.blog.title);
  assert.equal(blog.integration.clientId, CONTENT_CLIENT_ID);
  assert.equal(blog.titleImages.length, 1);
  assert.match(blog.titleImages[0].id, /^Blogs\/mcp_[0-9a-f]{32}$/);
  // No Cloudinary logo overlay: the banner already has the real logo.
  assert.doesNotMatch(blog.titleImages[0].secure_url, /l_|overlay/);
  assert.equal(blog.titleImageAlt, outputs.write.blog.titleImageAlt);
  assert.equal(result.output.status, "draft");
  assert.equal(String(result.job.blog), String(blog._id));
  assert.deepEqual(repo.used, ["t1"]);

  // A retry of the same attempt replays: still one draft.
  await draftStage({
    job: JOB,
    outputs,
    deps: { drafts, repo, download: async () => banner },
  });
  assert.equal(store.blogs.length, 1);
});

test("a failed read-back deletes the draft and the step retries with new keys", async () => {
  const { store, drafts } = setupTools();
  const repo = draftRepo(store);
  const outputs = await writtenOutputs();
  const banner = await bannerWebp();
  const broken = {
    ...drafts,
    getDraft: async (id) => ({
      blog: { ...(await drafts.getDraft(id)).blog, titleImages: [] },
    }),
  };
  await assert.rejects(
    draftStage({
      job: JOB,
      outputs,
      deps: { drafts: broken, repo, download: async () => banner },
    }),
    { code: "READBACK_FAILED", retryable: true },
  );
  assert.equal(store.blogs.length, 0, "rolled back");
  assert.equal(repo.used.length, 0);

  const retried = await draftStage({
    job: { ...JOB, attempts: 1 },
    outputs,
    deps: { drafts, repo, download: async () => banner },
  });
  assert.equal(store.blogs.length, 1);
  assert.equal(store.blogs[0].status, "draft");
  assert.equal(retried.output.blogId, String(store.blogs[0]._id));
});

test("a draft left by a crashed attempt is adopted, not duplicated", async () => {
  const { store, drafts } = setupTools();
  const repo = draftRepo(store);
  const outputs = await writtenOutputs();
  const banner = await bannerWebp();
  const first = await draftStage({
    job: JOB,
    outputs,
    deps: { drafts, repo, download: async () => banner },
  });
  // Next attempt (new keys) finds the same content already saved by us.
  const again = await draftStage({
    job: { ...JOB, attempts: 2 },
    outputs,
    deps: { drafts, repo, download: async () => banner },
  });
  assert.equal(again.output.blogId, first.output.blogId);
  assert.equal(store.blogs.length, 1);
});

test("an existing blog with the same title fails the step for good", async () => {
  const { store, drafts } = setupTools();
  const outputs = await writtenOutputs();
  store.blogs.push({
    _id: "000000000000000000000001",
    title: outputs.write.blog.title,
    status: "published",
    description: "<p>x</p>",
  });
  await assert.rejects(
    draftStage({
      job: JOB,
      outputs,
      deps: {
        drafts,
        repo: draftRepo(store),
        download: async () => bannerWebp(),
      },
    }),
    { code: "DUPLICATE_TITLE", retryable: false },
  );
});

test("the draft facade exposes no publish operation and has no publish scope", async () => {
  const calls = [];
  const fakeTools = new Proxy(
    {},
    {
      get: (_t, prop) => async (args, ctx) => {
        calls.push({ prop, ctx });
        return {};
      },
    },
  );
  const facade = createDraftFacade(fakeTools);
  assert.deepEqual(Object.keys(facade).sort(), [
    "attachBanner",
    "createDraft",
    "getDraft",
    "uploadBanner",
  ]);
  await facade.createDraft({ idempotencyKey: "k" });
  assert.deepEqual(calls[0].ctx.auth.scopes, ["blogs:write", "media:upload"]);
  assert.equal(calls[0].ctx.auth.clientId, CONTENT_CLIENT_ID);
});

// ---- alerts ------------------------------------------------------------------

test("Discord alerts describe each event and skip when no webhook is set", async () => {
  const sent = [];
  const settings = {
    ...blogSettings(),
    alerts: { discordWebhookSecretKey: "discord_webhook" },
    links: { crmDraftUrl: "https://crm.example/blogs/{id}" },
  };
  const alerts = createContentAlerts({
    getSecret: async () => "https://discord.com/api/webhooks/1/x",
    getContentSettings: async () => settings,
    send: async (url, body) => sent.push({ url, body }),
  });
  await alerts.onEvent({
    type: "drafted",
    key: "2026-12-05:afternoon",
    blog: "b1",
  });
  await alerts.onEvent({
    type: "failed",
    key: "k",
    stage: "write",
    error: { code: "TIMEOUT", message: "slow" },
    filledBy: "buffer:1",
  });
  await alerts.onEvent({
    type: "missed",
    key: "k2",
    from: "image_raw",
    filledBy: null,
  });
  assert.equal((await alerts.onEvent({ type: "other" })).reason, "ignored");
  assert.equal(sent.length, 3);
  assert.match(
    sent[0].body.content,
    /draft ready for review.*\n.*https:\/\/crm\.example\/blogs\/b1/s,
  );
  assert.match(
    sent[1].body.content,
    /failed at write: TIMEOUT slow\nA spare post \(buffer:1\)/,
  );
  assert.match(sent[2].body.content, /missed its deadline .*No spare post/s);
  assert.equal(draftLink({ links: { crmDraftUrl: "" } }, "b1"), null);

  const silent = createContentAlerts({
    getSecret: async () => null,
    getContentSettings: async () => settings,
    send: async () => assert.fail("sent"),
  });
  assert.equal(
    (await silent.onEvent({ type: "drafted", key: "k" })).reason,
    "no_webhook",
  );
});

// ---- buffer fallback ---------------------------------------------------------

test("a failed slot is replaced by a spare post, which is then drafted", async () => {
  const store = createMemoryStore();
  const events = [];
  const stages = okStages();
  stages.write = async () => {
    throw Object.assign(new Error("bad"), { retryable: false });
  };
  const settings = fixedSettings();
  const dispatcher = createContentDispatcher({
    store,
    settingsService: { getContentSettings: async () => settings },
    channels: { blog: { name: "blog", stages } },
    owner: "me",
    clock: () => NOW,
    hooks: { onEvent: (e) => events.push(e) },
    log: quietLog,
  });
  // A finished spare post waiting in the buffer.
  await store.ensureSlotJob(
    {
      key: "buffer:1",
      channel: "blog",
      kind: "buffer",
      date: "2026-12-04",
      slot: "buffer-1",
      timezone: "Asia/Kolkata",
      prepareAt: new Date(NOW - 86400000),
      draftBy: new Date(NOW + 86400000 * 30),
    },
    new Date(NOW),
  );
  Object.assign(store.jobs[0], {
    status: "buffer",
    createdAt: new Date(NOW - 1000),
  });

  const result = await dispatcher.run();
  const slot = store.jobs.find((j) => j.key === "2026-12-05:afternoon");
  const spare = store.jobs.find((j) => j.key === "buffer:1");
  assert.equal(slot.status, "failed:write");
  assert.equal(slot.filledBy, "buffer:1");
  assert.equal(spare.status, "drafted");
  assert.equal(spare.fillsSlot, "2026-12-05:afternoon");
  assert.deepEqual(result.buffersUsed, [
    { slot: "2026-12-05:afternoon", buffer: "buffer:1" },
  ]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["buffer_used", "failed", "drafted"],
  );
  assert.equal(events[2].fillsSlot, "2026-12-05:afternoon");
});

// ---- slot board ----------------------------------------------------------------

const fakeModel = (rows) => ({
  find: () => {
    const query = {
      sort: () => query,
      select: () => query,
      lean: async () => rows,
    };
    return query;
  },
});

test("slot board lists the day's jobs with progress and step summaries", async () => {
  const job = {
    _id: "j1",
    key: "2026-12-05:afternoon",
    kind: "slot",
    date: "2026-12-05",
    slot: "afternoon",
    status: "failed:brand",
    attempts: 3,
    prepareAt: new Date("2026-12-05T03:30:00Z"),
    draftBy: new Date("2026-12-05T06:30:00Z"),
    lastError: {
      stage: "brand",
      code: "FONTS_MISSING",
      message: "x",
      at: new Date(NOW),
    },
    filledBy: "buffer:1",
    history: [
      { status: "planned", at: new Date(NOW) },
      { status: "text_ready", from: "planned", at: new Date(NOW) },
      { status: "image_raw", from: "text_ready", at: new Date(NOW) },
      {
        status: "failed:brand",
        from: "image_raw",
        stage: "brand",
        at: new Date(NOW),
      },
    ],
  };
  const spare = {
    _id: "j2",
    key: "buffer:1",
    kind: "buffer",
    status: "buffer",
    history: [],
  };
  const board = createContentBoard({
    Job: fakeModel([job, spare]),
    Output: fakeModel([
      { job: "j1", stage: "plan", data: { title: "RO guide topic" } },
      {
        job: "j1",
        stage: "write",
        data: {
          blog: { title: "RO Water Purifier Guide", slug: "ro-guide" },
          wordCount: 1300,
          warnings: ["w1"],
        },
      },
    ]),
    Asset: fakeModel([
      { job: "j1", kind: "raw", url: "https://res.cloudinary.com/raw.png" },
    ]),
    ScheduledJob: {
      findOne: () => ({
        select: () => ({
          lean: async () => ({
            enabled: true,
            lastRunAt: new Date(NOW),
            lastStatus: "success",
          }),
        }),
      }),
    },
    State: {
      findOne: () => ({
        lean: async () => ({
          data: {
            checkedAt: "2026-12-05T04:00:00.000Z",
            findings: [
              { key: "buffer_empty", level: "info", message: "m", extra: 1 },
            ],
          },
        }),
      }),
    },
    settingsService: { getContentSettings: async () => blogSettings() },
    clock: () => NOW,
  });
  const data = await board.list();
  assert.equal(data.health.dispatcher.lastStatus, "success");
  assert.deepEqual(data.health.watchdog.findings, [
    { key: "buffer_empty", level: "info", message: "m" },
  ]);
  assert.equal(data.date, "2026-12-05");
  assert.equal(data.jobs.length, 1);
  const view = data.jobs[0];
  assert.equal(view.progress, 2, "reached image_raw before failing");
  assert.equal(view.title, "RO Water Purifier Guide");
  assert.equal(view.topic, "RO guide topic");
  assert.equal(view.rawImageUrl, "https://res.cloudinary.com/raw.png");
  assert.equal(view.lastError.code, "FONTS_MISSING");
  assert.equal(view.filledBy, "buffer:1");
  assert.deepEqual(data.buffer, {
    target: 5,
    ready: 1,
    jobs: [jobView(spare)],
  });
  await assert.rejects(board.list({ date: "5-12-2026" }), {
    code: "INVALID_DATE",
  });
});
