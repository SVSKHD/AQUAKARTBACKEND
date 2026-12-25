import test from "node:test";
import assert from "node:assert/strict";
import {
  brandingOf,
  hashtagsIn,
  overallStatus,
  recordFromAsset,
  recordFromPost,
  sourceOf,
} from "../src/social/publishingHistory/record.js";
import {
  createPublishingHistory,
  parseHistoryQuery,
} from "../src/social/publishingHistory/service.js";
import { createMongoHistorySources } from "../src/social/publishingHistory/sources.js";
import { createPublishingHistoryController } from "../src/controllers/crm/publishingHistory.js";
import { createSocialPostRouter } from "../src/routes/crm/socialPosts.js";

// Fixtures only: no database, no platform calls.

const NOW = new Date("2026-12-24T06:00:00Z"); // Thursday, 11:30 IST
let serial = 0;
const post = (over = {}) => ({
  _id: `64${String((serial += 1)).padStart(22, "0")}`,
  platforms: ["instagram"],
  title: "Hard water and hair",
  caption: "Soft water helps.\n#softener #నీటి",
  status: "published",
  format: "image",
  media: { publicId: "Blogs/mcp_a", imageUrl: "https://img/a.jpg" },
  integration: { source: "mcp", clientId: "c1", clientName: "Claude" },
  publishing: {
    instagram: {
      status: "published",
      externalId: "ig1",
      permalink: "https://www.instagram.com/p/1/",
      publishedAt: "2026-12-24T04:00:00Z",
    },
  },
  createdAt: "2026-12-20T04:00:00Z",
  updatedAt: "2026-12-24T04:00:00Z",
  ...over,
});
const external = (over = {}) => ({
  sourceSha256: "s",
  category: "education",
  language: "te",
  preBranded: true,
  variants: {
    original: { publicId: "v/original" },
    plain: { publicId: "v/original" },
    branded: { publicId: "v/branded" },
  },
  ...over,
});
const reel = (over = {}) =>
  post({
    format: "reel",
    platforms: ["instagram", "threads", "youtube"],
    reel: {
      render: {
        status: "ready",
        video: { publicId: "v/original", url: "https://vid/a.mp4" },
      },
      external: external(),
    },
    threads: {
      state: "published",
      text: "Short text #softener",
      permalink: "https://www.threads.net/t/1",
      publishedAt: "2026-12-24T04:05:00Z",
    },
    youtube: {
      state: "published",
      videoId: "yt1",
      url: "https://www.youtube.com/shorts/yt1",
      privacy: "unlisted",
      publishedAt: "2026-12-24T04:10:00Z",
      meta: {
        title: "YT title",
        description: "YT text #shorts",
        tags: ["softener"],
        language: "te",
        privacy: "unlisted",
      },
    },
    ...over,
  });

const historyOf = (
  posts,
  { assets = [], clients = new Map(), settings } = {},
) =>
  createPublishingHistory({
    sources: {
      posts: async () => posts,
      directAssets: async () => assets,
      clients: async () => clients,
    },
    getSettings: async () => settings || {},
    clock: () => NOW,
  });

test("one record groups the three platforms with what each was sent", () => {
  const record = recordFromPost(reel());
  assert.equal(record.status, "successful");
  assert.equal(record.publications, 3);
  assert.equal(record.language, "te");
  assert.equal(record.topic, "education");
  const [ig, threads, yt] = record.platforms;
  assert.equal(ig.title, null);
  assert.deepEqual(ig.hashtags, ["#softener", "#నీటి"]);
  assert.equal(threads.description, "Short text #softener");
  assert.deepEqual(
    [yt.title, yt.description, yt.hashtags, yt.tags, yt.privacy, yt.url],
    [
      "YT title",
      "YT text #shorts",
      ["#shorts"],
      ["softener"],
      "unlisted",
      "https://www.youtube.com/shorts/yt1",
    ],
  );
  assert.equal(record.date, "2026-12-24T04:00:00.000Z");
});

test("the status comes from the platform results, not the post's status", () => {
  const of = (over) => recordFromPost(reel(over))?.status;
  const lastError = { code: "QUOTA", message: "Quota", at: NOW };
  assert.equal(of({ youtube: { state: "failed", lastError } }), "partial");
  assert.equal(of({ youtube: { state: "processing" } }), "partial");
  assert.equal(
    of({ threads: { state: "skipped" }, youtube: { state: "skipped" } }),
    "successful",
  );
  // Instagram failed (the post is back to approved) but YouTube is live.
  const igFailed = { instagram: { status: "failed", lastError } };
  assert.equal(
    of({
      status: "approved",
      publishing: igFailed,
      threads: undefined,
    }),
    "partial",
  );
  assert.equal(
    of({
      status: "approved",
      publishing: igFailed,
      threads: undefined,
      youtube: { state: "failed", lastError },
    }),
    "failed",
  );
  // The server will try again: pending, with the last error shown.
  const retry = recordFromPost(
    post({
      status: "approved",
      publishing: igFailed,
      publishSchedule: {
        state: "scheduled",
        nextAttemptAt: "2026-12-24T07:00:00Z",
      },
    }),
  );
  assert.equal(retry.status, "pending");
  assert.equal(retry.platforms[0].error.code, "QUOTA");
  assert.equal(retry.platforms[0].plannedAt, "2026-12-24T07:00:00.000Z");
});

test("an uncertain result is waiting for a check, never a failure", () => {
  const record = recordFromPost(
    post({
      status: "approved",
      publishing: { instagram: { status: "failed", outcome: "uncertain" } },
    }),
  );
  assert.equal(record.status, "pending");
  assert.equal(record.needsCheck, true);
});

test("drafts and posts nobody sent aren't publishing records", () => {
  assert.equal(
    recordFromPost(post({ status: "approved", publishing: undefined })),
    null,
  );
  assert.equal(overallStatus([]), null);
});

test("a scheduled post shows every platform it is going to", () => {
  const record = recordFromPost(
    reel({
      status: "approved",
      publishing: undefined,
      threads: undefined,
      youtube: undefined,
      threadsOnPublish: true,
      publishSchedule: {
        state: "scheduled",
        mode: "later",
        at: "2026-12-25T04:00:00Z",
      },
    }),
  );
  assert.equal(record.status, "pending");
  assert.deepEqual(
    record.platforms.map((r) => [r.platform, r.status]),
    [
      ["instagram", "pending"],
      ["threads", "pending"],
      ["youtube", "pending"],
    ],
  );
  assert.equal(record.date, "2026-12-25T04:00:00.000Z");
  assert.equal(record.release.scheduled, true);
});

test("a post for Threads and YouTube only has no Instagram result", () => {
  const record = recordFromPost(
    reel({
      platforms: ["threads", "youtube"],
      publishing: { instagram: { status: "skipped" } },
    }),
  );
  assert.deepEqual(
    record.platforms.map((r) => r.platform),
    ["threads", "youtube"],
  );
  assert.equal(record.status, "successful");
});

test("sources: Claude only when the client can be verified", () => {
  const kind = (integration, manual, clients) =>
    sourceOf({ integration, manual }, clients).kind;
  assert.equal(
    kind({ clientId: "x", clientName: "Claude Code" }),
    "claude_mcp",
  );
  assert.equal(kind({ clientId: "x", clientName: "ChatGPT" }), "other");
  assert.equal(kind({ clientId: "x" }), "other");
  assert.equal(kind({}), "other");
  assert.equal(kind({ clientId: "content-automation" }), "crm_automation");
  assert.equal(kind({ clientId: "content-automation" }, true), "crm_manual");
  assert.equal(kind({ source: "crm", clientId: "crm" }), "crm_manual");
  const clients = new Map([
    ["old", { clientId: "old", clientName: "Claude" }],
    [
      "host",
      {
        clientId: "host",
        clientName: "MCP client",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
      },
    ],
    [
      "fake",
      { clientId: "fake", redirectUris: ["https://claude.ai.example.com/cb"] },
    ],
  ]);
  assert.equal(kind({ clientId: "old" }, false, clients), "claude_mcp");
  assert.equal(kind({ clientId: "host" }, false, clients), "claude_mcp");
  assert.equal(kind({ clientId: "fake" }, false, clients), "other");
  // Image studio posts are a person's request in the CRM.
  const automation = { source: "mcp", clientId: "content-automation" };
  assert.equal(
    recordFromPost(
      post({ integration: automation, campaign: { slot: "studio" } }),
    ).source.kind,
    "crm_manual",
  );
  assert.equal(
    recordFromPost(
      post({ integration: automation, campaign: { slot: "morning" } }),
    ).source.kind,
    "crm_automation",
  );
});

test("branding: embedded branding kept only without an overlay", () => {
  const of = (ext, used = "v/original") =>
    brandingOf({
      reel: { external: ext, render: { video: { publicId: used } } },
    });
  assert.deepEqual(of(external()), {
    state: "preserved",
    embedded: true,
    keptAsUploaded: true,
  });
  // Re-encoded for the Reels rules, still without an overlay.
  assert.equal(
    of(external({ variants: { plain: { publicId: "p" } } }), "p")
      .keptAsUploaded,
    false,
  );
  assert.equal(of(external(), "v/branded").state, "overlay_added");
  assert.equal(of(external({ preBranded: false })).state, "no_overlay");
  // Imported before the overlay switch: always had the overlay.
  assert.equal(of(external({ variants: undefined })).state, "overlay_added");
  assert.equal(brandingOf(post()).state, "not_applicable");
});

test("the record outlives its deleted media", () => {
  const record = recordFromPost(
    reel({
      cleanup: {
        finishedAt: "2026-12-24T05:00:00Z",
        deleted: [{ publicId: "v/original" }],
      },
    }),
  );
  assert.equal(record.media.removed, true);
  assert.equal(record.media.previewUrl, null);
  assert.equal(record.media.thumbnailUrl, "https://img/a.jpg");
  assert.equal(record.publications, 3);
  assert.ok(record.platforms.every((r) => r.url));
});

test("direct Instagram uploads are records of their own", () => {
  const clients = new Map([["c9", { clientId: "c9", clientName: "Claude" }]]);
  const asset = {
    assetId: "iga_1",
    clientId: "c9",
    status: "CLEANED",
    instagramMediaId: "m1",
    permalink: "https://www.instagram.com/p/9/",
    caption: "First line\nMore #ro",
    publishedAt: "2026-12-01T04:00:00Z",
    secureUrl: "https://img/gone.jpg",
  };
  const record = recordFromAsset(asset, { clients });
  assert.equal(record.source.kind, "claude_mcp");
  assert.equal(record.status, "successful");
  assert.equal(record.title, "First line");
  assert.equal(record.media.removed, true);
  assert.equal(record.media.thumbnailUrl, null);
  // Uploaded and cleaned, never published.
  assert.equal(recordFromAsset({ ...asset, instagramMediaId: null }), null);
  assert.equal(recordFromAsset({ ...asset, status: "UPLOADED" }), null);
});

test("counts: unique content apart from cross-platform publications", async () => {
  const data = await historyOf([
    reel(), // 3 publications today
    post(), // 1 today
    // Instagram on Monday, YouTube on Wednesday: one original, two dates.
    reel({
      publishing: {
        instagram: { status: "published", publishedAt: "2026-12-21T04:00:00Z" },
      },
      threads: { state: "failed" },
      youtube: { state: "published", publishedAt: "2026-12-23T04:00:00Z" },
    }),
    // 23:00 UTC on the 30th is 1 December in India.
    post({
      publishing: {
        instagram: { status: "published", publishedAt: "2026-11-30T23:00:00Z" },
      },
    }),
  ]).list({});
  assert.deepEqual(data.periods, {
    today: { content: 2, publications: 4 },
    week: { content: 3, publications: 6 },
    month: { content: 4, publications: 7 },
  });
  assert.equal(data.summary.content, 4);
  assert.equal(data.summary.publications, 7);
  assert.deepEqual(data.summary.byPlatform, {
    instagram: 4,
    threads: 1,
    youtube: 2,
  });
  assert.deepEqual(data.statusCounts, {
    successful: 3,
    partial: 1,
    pending: 0,
    failed: 0,
  });
  assert.equal(data.series.buckets.length, 30);
  assert.deepEqual(data.series.buckets.at(-1), {
    start: "2026-12-24",
    content: 2,
    publications: 4,
  });
});

test("weekly and monthly series, zero-filled and Monday-based", async () => {
  const history = historyOf([post()]);
  const week = (await history.list({ groupBy: "week" })).series;
  assert.equal(week.buckets.length, 12);
  assert.equal(week.buckets.at(-1).start, "2026-12-21");
  assert.equal(week.buckets.at(-1).publications, 1);
  const month = (
    await history.list({
      groupBy: "month",
      from: "2026-10-15",
      to: "2026-12-31",
    })
  ).series;
  assert.deepEqual(
    month.buckets.map((b) => [b.start, b.publications]),
    [
      ["2026-10-01", 0],
      ["2026-11-01", 0],
      ["2026-12-01", 1],
    ],
  );
  const long = (await history.list({ from: "2020-01-01" })).series;
  assert.equal(long.buckets.length, 92);
  assert.equal(long.truncated, true);
});

test("filters: date, platform, topic, source, status and search", async () => {
  const history = historyOf([
    reel({ title: "A" }),
    post({ title: "B", campaign: { topic: "RO care", slot: "morning" } }),
    post({
      title: "C",
      integration: { source: "mcp", clientId: "content-automation" },
      status: "approved",
      publishing: {
        instagram: {
          status: "failed",
          lastError: { code: "X", message: "x", at: "2026-12-10T04:00:00Z" },
        },
      },
    }),
  ]);
  const titles = async (query) =>
    (await history.list(query)).items.map((r) => r.title).sort();
  assert.deepEqual(await titles({}), ["A", "B", "C"]);
  assert.deepEqual(await titles({ platform: "youtube" }), ["A"]);
  assert.deepEqual(await titles({ topic: "ro CARE" }), ["B"]);
  assert.deepEqual(await titles({ source: "crm_automation" }), ["C"]);
  assert.deepEqual(await titles({ status: "failed" }), ["C"]);
  assert.deepEqual(await titles({ from: "2026-12-24", to: "2026-12-24" }), [
    "A",
    "B",
  ]);
  assert.deepEqual(await titles({ to: "2026-12-10" }), ["C"]);
  assert.deepEqual(await titles({ q: "yt title" }), ["A"]);
  // A platform filter counts that platform only.
  const youtube = await history.list({ platform: "youtube" });
  assert.equal(youtube.summary.publications, 1);
  // The status switch keeps its counts while one is chosen.
  const failed = await history.list({ status: "failed" });
  assert.equal(failed.statusCounts.successful, 2);
  assert.deepEqual(
    (await history.list({})).topics.map((t) => t.topic),
    ["education", "RO care"],
  );
});

test("pages stay in range", async () => {
  const history = historyOf(Array.from({ length: 5 }, () => post()));
  const data = await history.list({ page: "9", limit: "2" });
  assert.deepEqual(
    [data.page, data.pages, data.total, data.items.length],
    [3, 3, 5, 1],
  );
});

test("bad filters are refused with the field", async () => {
  for (const [query, field] of [
    [{ platform: "tiktok" }, "platform"],
    [{ from: "2026-02-30" }, "from"],
    [{ from: "2026-12-02", to: "2026-12-01" }, "to"],
    [{ status: "ok" }, "status"],
  ])
    assert.throws(
      () => parseHistoryQuery(query),
      (error) => error.status === 400 && error.field === field,
    );
  // Repeated parameters arrive as lists: ignored, not passed on.
  assert.equal(parseHistoryQuery({ q: ["a", { $ne: 1 }] }).q, "");
  const answer = async (query, history) => {
    const res = {
      code: 200,
      status(code) {
        this.code = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    await createPublishingHistoryController({ history }).list({ query }, res);
    return res;
  };
  const bad = await answer({ status: "ok" }, historyOf([]));
  assert.equal(bad.code, 400);
  assert.equal(bad.body.details.field, "status");
  const good = await answer({}, historyOf([]));
  assert.equal(good.body.success, true);
  assert.equal(good.body.data.total, 0);
});

test("Mongo reads: only sent posts, linked assets left out, no session URL", async () => {
  const calls = [];
  const chain = (rows) => {
    const q = {
      select: (fields) => (calls.push(["select", fields]), q),
      sort: () => q,
      limit: () => q,
      lean: async () => rows,
    };
    return q;
  };
  const model = (name) => ({
    find: (filter) => (calls.push([name, filter]), chain([])),
    distinct: async (path) =>
      path.endsWith("assetId") ? ["iga_1", null] : ["m1"],
  });
  const sources = createMongoHistorySources({
    Post: model("post"),
    Asset: model("asset"),
    Client: model("client"),
  });
  await sources.posts();
  await sources.directAssets();
  const asset = calls.find(([name]) => name === "asset")[1];
  assert.deepEqual(asset.assetId, { $nin: ["iga_1"] });
  assert.deepEqual(asset.instagramMediaId, { $nin: ["m1"] });
  assert.ok(asset.clientId.$nin.includes("crm"));
  const fields = calls.find(([name]) => name === "select")[1];
  assert.ok(!/sessionUrl|\byoutube\b(?!\.|M|O)/.test(fields));
  assert.equal((await sources.clients([])).size, 0);
});

test("hashtags keep Indian-language vowel signs", () => {
  assert.deepEqual(hashtagsIn("#పానీ #पानी #a #a"), ["#పానీ", "#पानी", "#a"]);
});

test("the route is matched before /:id and needs social.read", () => {
  const router = createSocialPostRouter({}, async () => {}, {
    publishingHistory: { list: function historyList() {} },
  });
  const paths = router.stack.map((layer) => layer.route?.path);
  assert.ok(
    paths.indexOf("/publishing-history") !== -1 &&
      paths.indexOf("/publishing-history") < paths.indexOf("/:id"),
  );
  const route = router.stack.find(
    (layer) => layer.route?.path === "/publishing-history",
  ).route;
  assert.deepEqual(Object.keys(route.methods), ["get"]);
  // Sign-in and permission checks run first; the list comes last.
  assert.ok(route.stack.length >= 2);
  assert.equal(route.stack.at(-1).handle.name, "historyList");
});
