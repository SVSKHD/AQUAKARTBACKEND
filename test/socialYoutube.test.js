import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createYoutubeAuth } from "../src/social/youtube/auth.js";
import { createYoutubeApi } from "../src/social/youtube/api.js";
import {
  YOUTUBE_REFRESH_TOKEN_KEY,
  YOUTUBE_SCOPES,
  readYoutubeConfig,
} from "../src/social/youtube/config.js";
import {
  insertBody,
  parseYoutubeMeta,
  tagsLength,
  youtubeMetaOf,
} from "../src/social/youtube/metadata.js";
import { createYoutubePublisher } from "../src/social/youtube/publisher.js";
import { createPublishScheduler } from "../src/social/publishSchedule.js";
import {
  instagramWanted,
  publishBlockers,
  youtubeView,
  youtubeWanted,
} from "../src/social/views.js";
import { destinationsDone } from "../src/social/cleanup.js";

// All Google calls are mocked: nothing reaches Google or YouTube.

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const quiet = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
const REDIRECT = "https://api.aquakart.co.in/v1/social/youtube/callback";

const getPath = (obj, path) =>
  path
    .split(".")
    .reduce((value, key) => (value == null ? undefined : value[key]), obj);
const setPath = (obj, path, value) => {
  const keys = path.split(".");
  let cursor = obj;
  for (const key of keys.slice(0, -1)) {
    if (cursor[key] == null || typeof cursor[key] !== "object")
      cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[keys.at(-1)] = value;
};
const matchesOne = (doc, path, expected) => {
  const value = getPath(doc, path);
  if (expected && typeof expected === "object" && !(expected instanceof Date)) {
    if ("$in" in expected) return expected.$in.includes(value);
    if ("$gt" in expected) return value > expected.$gt;
  }
  if (expected === null) return value == null;
  return value === expected;
};
const matches = (doc, condition = {}) =>
  Object.entries(condition).every(([path, expected]) =>
    matchesOne(doc, path, expected),
  );

// --- Google OAuth fakes -------------------------------------------------

const memoryModel = () => {
  const rows = [];
  return {
    rows,
    async create(doc) {
      rows.push({ ...doc });
      return doc;
    },
    async findOne(query) {
      return rows.find((row) => matches(row, query)) || null;
    },
    async findOneAndUpdate(query, update, options = {}) {
      let row = rows.find((r) => matches(r, query));
      if (!row) {
        if (!options.upsert) return null;
        row = { ...query };
        rows.push(row);
      }
      for (const [path, value] of Object.entries(update.$set || {}))
        setPath(row, path, value);
      return row;
    },
  };
};
// Connection.findOne(...).lean()
const connectionModel = () => {
  const model = memoryModel();
  const findOne = model.findOne.bind(model);
  model.findOne = (query) => {
    const promise = findOne(query);
    promise.lean = () => promise;
    return promise;
  };
  return model;
};

const authSetup = ({ env = {}, api: overrides = {} } = {}) => {
  const values = {
    YOUTUBE_CLIENT_ID: "client-id.apps.googleusercontent.com",
    YOUTUBE_CLIENT_SECRET: "test-secret-value",
    YOUTUBE_REDIRECT_URI: REDIRECT,
    ...env,
  };
  const envStore = {
    writes: [],
    async set(name, input) {
      this.writes.push(name);
      values[name] = input.value;
    },
    async remove(name) {
      delete values[name];
    },
  };
  const calls = { exchange: 0, refresh: 0, revoke: 0, channel: 0 };
  const api = {
    async exchangeCode() {
      calls.exchange += 1;
      return {
        access_token: "ya29.access-token-one",
        refresh_token: "1//refresh-token-one",
        expires_in: 3599,
        scope: YOUTUBE_SCOPES.join(" "),
      };
    },
    async refresh() {
      calls.refresh += 1;
      return {
        access_token: `ya29.refreshed-${calls.refresh}`,
        expires_in: 3599,
      };
    },
    async revoke() {
      calls.revoke += 1;
      return true;
    },
    async myChannel() {
      calls.channel += 1;
      return {
        id: "UC_aquakart",
        title: "Aquakart",
        customUrl: "@aquakart",
        thumbnailUrl: "https://yt3.example/pic.jpg",
      };
    },
    ...overrides,
  };
  let now = new Date("2026-12-25T05:00:00.000Z");
  const State = memoryModel();
  const Connection = connectionModel();
  const logs = [];
  const auth = createYoutubeAuth({
    getConfig: () => readYoutubeConfig(values),
    api,
    Connection,
    State,
    envStore,
    now: () => now,
    log: { info: (l) => logs.push(l), warn: (l) => logs.push(l) },
  });
  return {
    auth,
    api,
    calls,
    values,
    envStore,
    State,
    Connection,
    logs,
    advance: (ms) => {
      now = new Date(now.getTime() + ms);
    },
  };
};

const stateOf = (authorizeUrl) =>
  new URL(authorizeUrl).searchParams.get("state");

test("YouTube OAuth: authorize asks for offline access with consent and both scopes; the state is stored hashed", async () => {
  const t = authSetup();
  const { authorizeUrl } = await t.auth.authorize({
    userId: "u1",
    returnTo: "https://admin.aquakart.co.in",
  });
  const url = new URL(authorizeUrl);
  assert.equal(
    url.origin + url.pathname,
    "https://accounts.google.com/o/oauth2/v2/auth",
  );
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
  assert.deepEqual(url.searchParams.get("scope").split(" "), [
    ...YOUTUBE_SCOPES,
  ]);
  const state = stateOf(authorizeUrl);
  assert.equal(t.State.rows.length, 1);
  assert.equal(t.State.rows[0].stateHash, sha(state));
  assert.ok(
    !JSON.stringify(t.State.rows).includes(state),
    "raw state never stored",
  );

  // Not configured: a clear 503 naming the variables.
  const bare = authSetup({ env: { YOUTUBE_CLIENT_SECRET: "" } });
  await assert.rejects(bare.auth.authorize({}), (error) => {
    assert.equal(error.code, "YOUTUBE_NOT_CONFIGURED");
    assert.deepEqual(error.details.missing, ["YOUTUBE_CLIENT_SECRET"]);
    return true;
  });
});

test("YouTube OAuth: the callback stores only the refresh token (aqua-env, secret), records the channel and refuses replays", async () => {
  const t = authSetup();
  const { authorizeUrl } = await t.auth.authorize({ userId: "u1" });
  const state = stateOf(authorizeUrl);
  const { location } = await t.auth.handleCallback({ state, code: "4/code" });
  const back = new URL(location);
  assert.equal(back.searchParams.get("meta"), "connected");
  assert.equal(back.searchParams.get("platform"), "youtube");
  assert.deepEqual(t.envStore.writes, [YOUTUBE_REFRESH_TOKEN_KEY]);
  assert.equal(t.values.YOUTUBE_REFRESH_TOKEN, "1//refresh-token-one");
  const row = t.Connection.rows[0];
  assert.equal(row.accountId, "UC_aquakart");
  assert.equal(row.username, "Aquakart");
  assert.equal(row.pictureUrl, "https://yt3.example/pic.jpg");
  const status = await t.auth.status();
  assert.equal(status.health, "connected");
  assert.equal(status.connection.title, "Aquakart");
  const text = JSON.stringify({
    status,
    rows: t.Connection.rows,
    logs: t.logs,
  });
  for (const secret of [
    "1//refresh-token-one",
    "ya29.access-token-one",
    "4/code",
    "test-secret-value",
  ])
    assert.ok(!text.includes(secret), `${secret} leaked`);

  // The same state again: refused, nothing exchanged.
  const replay = await t.auth.handleCallback({ state, code: "4/code" });
  assert.equal(
    new URL(replay.location).searchParams.get("reason"),
    "replayed_state",
  );
  assert.equal(t.calls.exchange, 1);

  // The stored access token is used until a minute before it expires.
  assert.equal(await t.auth.accessToken(), "ya29.access-token-one");
  assert.equal(t.calls.refresh, 0);
});

test("YouTube OAuth: denied, no refresh token, missing scope and a pinned channel are refused without storing anything", async () => {
  const denied = authSetup();
  let state = stateOf((await denied.auth.authorize({})).authorizeUrl);
  let back = await denied.auth.handleCallback({
    state,
    error: "access_denied",
  });
  assert.equal(new URL(back.location).searchParams.get("reason"), "denied");

  const noRefresh = authSetup({
    api: {
      async exchangeCode() {
        return { access_token: "ya29.x", scope: YOUTUBE_SCOPES.join(" ") };
      },
    },
  });
  state = stateOf((await noRefresh.auth.authorize({})).authorizeUrl);
  back = await noRefresh.auth.handleCallback({ state, code: "c" });
  assert.equal(
    new URL(back.location).searchParams.get("reason"),
    "exchange_failed",
  );
  assert.equal(noRefresh.envStore.writes.length, 0);

  const readOnly = authSetup({
    api: {
      async exchangeCode() {
        return {
          access_token: "ya29.x",
          refresh_token: "1//r",
          scope: "https://www.googleapis.com/auth/youtube.readonly",
        };
      },
    },
  });
  state = stateOf((await readOnly.auth.authorize({})).authorizeUrl);
  back = await readOnly.auth.handleCallback({ state, code: "c" });
  assert.equal(
    new URL(back.location).searchParams.get("reason"),
    "missing_permissions",
  );

  const pinned = authSetup({ env: { YOUTUBE_CHANNEL_ID: "UC_other" } });
  state = stateOf((await pinned.auth.authorize({})).authorizeUrl);
  back = await pinned.auth.handleCallback({ state, code: "c" });
  assert.equal(
    new URL(back.location).searchParams.get("reason"),
    "wrong_account",
  );
  assert.equal(pinned.envStore.writes.length, 0);
  assert.equal(pinned.calls.revoke, 1, "the unwanted grant is revoked");
});

test("YouTube tokens: refreshed when expired; a revoked refresh token marks the connection for reconnecting and stops publishing", async () => {
  const t = authSetup({ env: { YOUTUBE_REFRESH_TOKEN: "1//stored" } });
  assert.equal(await t.auth.accessToken(), "ya29.refreshed-1");
  assert.equal(await t.auth.accessToken(), "ya29.refreshed-1", "cached");
  t.advance(59 * 60 * 1000);
  assert.equal(
    await t.auth.accessToken(),
    "ya29.refreshed-2",
    "refreshed early",
  );
  assert.equal((await t.auth.publishReadiness()).ok, true);

  t.api.refresh = async () => {
    throw Object.assign(new Error("revoked"), {
      code: "YOUTUBE_RECONNECT_REQUIRED",
    });
  };
  t.advance(2 * 60 * 60 * 1000);
  await assert.rejects(t.auth.accessToken(), {
    code: "YOUTUBE_RECONNECT_REQUIRED",
  });
  const ready = await t.auth.publishReadiness();
  assert.equal(ready.ok, false);
  assert.equal(ready.code, "YOUTUBE_RECONNECT_REQUIRED");
  assert.equal((await t.auth.status()).health, "needs_reconnect");

  // Disconnect revokes and removes the stored token.
  const result = await t.auth.disconnect({ actorId: "u1" });
  assert.equal(result.disconnected, true);
  assert.equal(t.values.YOUTUBE_REFRESH_TOKEN, undefined);
  assert.equal(result.status.health, "not_connected");
  assert.equal((await t.auth.publishReadiness()).code, "YOUTUBE_NOT_CONNECTED");
});

test("YouTube API client: invalid_grant, quota and 5xx map to stable codes; resumable status reads 308 ranges", async () => {
  const responses = [];
  const fetchImpl = async () => responses.shift();
  const json = (status, body, headers = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers,
    });
  const api = createYoutubeApi({
    getConfig: () => ({
      clientId: "id",
      clientSecret: "s",
      requestTimeoutMs: 1000,
    }),
    fetchImpl,
  });
  responses.push(
    json(400, {
      error: "invalid_grant",
      error_description: "Token has been expired or revoked.",
    }),
  );
  await assert.rejects(api.refresh("1//x"), {
    code: "YOUTUBE_RECONNECT_REQUIRED",
  });
  responses.push(
    json(403, {
      error: { message: "quota", errors: [{ reason: "quotaExceeded" }] },
    }),
  );
  await assert.rejects(
    api.startUpload("t", { metadata: {}, bytes: 1 }),
    (error) => {
      assert.equal(error.code, "YOUTUBE_QUOTA_EXCEEDED");
      assert.equal(error.retryable, true);
      return true;
    },
  );
  responses.push(json(503, { error: { message: "backend" } }));
  await assert.rejects(api.getVideo("t", "v"), { code: "YOUTUBE_UNAVAILABLE" });
  responses.push(
    new Response(null, { status: 308, headers: { range: "bytes=0-999" } }),
  );
  assert.deepEqual(
    await api.uploadStatus("t", "https://upload.example/s", 5000),
    {
      done: false,
      next: 1000,
    },
  );
  responses.push(
    json(201, { id: "vid1", status: { uploadStatus: "uploaded" } }),
  );
  const done = await api.uploadStatus("t", "https://upload.example/s", 5000);
  assert.equal(done.video.id, "vid1");
  responses.push(new Response(null, { status: 404 }));
  assert.deepEqual(
    await api.uploadStatus("t", "https://upload.example/s", 5000),
    {
      expired: true,
    },
  );
});

test("YouTube metadata: limits checked; defaults are Telugu, private, not for kids, synthetic media disclosed for imported Reels", () => {
  assert.throws(() => parseYoutubeMeta({ title: "x".repeat(101) }), {
    code: "VALIDATION_FAILED",
  });
  assert.throws(() => parseYoutubeMeta({ privacy: "secret" }), {
    code: "VALIDATION_FAILED",
  });
  assert.throws(
    () =>
      parseYoutubeMeta({
        tags: Array.from({ length: 30 }, (_, i) => `water softener tip ${i}`),
      }),
    {
      code: "VALIDATION_FAILED",
    },
  );
  assert.throws(() => parseYoutubeMeta({ language: "Telugu!" }), {
    code: "VALIDATION_FAILED",
  });
  assert.deepEqual(
    parseYoutubeMeta({
      title: "<b>Soft</b> water",
      tags: ["#RO", "RO", "hard water"],
    }),
    {
      title: "bSoft/b water",
      tags: ["RO", "hard water"],
    },
  );
  assert.equal(tagsLength(["RO", "hard water"]), 2 + 12 + 1);

  const post = {
    title: "Why hard water ruins your geyser",
    caption: "Hard water? #Softener #AquaKart #Hyderabad",
    format: "reel",
    reel: { external: { language: "te" } },
  };
  const meta = youtubeMetaOf(post);
  assert.equal(meta.title, post.title);
  assert.equal(meta.description, post.caption);
  assert.deepEqual(meta.tags, ["Softener", "AquaKart", "Hyderabad"]);
  assert.equal(meta.language, "te");
  assert.equal(meta.audioLanguage, "te");
  assert.equal(meta.privacy, "private");
  assert.equal(meta.madeForKids, false);
  assert.equal(meta.containsSyntheticMedia, true);
  const body = insertBody({
    ...meta,
    privacy: "public",
    containsSyntheticMedia: false,
  });
  assert.deepEqual(body.status, {
    privacyStatus: "public",
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: false,
    embeddable: true,
  });
  assert.equal(body.snippet.defaultAudioLanguage, "te");
  assert.equal(
    youtubeMetaOf({ ...post, reel: {} }).containsSyntheticMedia,
    false,
  );
});

// --- Publisher --------------------------------------------------------------

const VIDEO = Buffer.from("MP4-BYTES-OF-THE-REEL-AS-UPLOADED");

const publishStore = (post) => ({
  post,
  async findSocialPost() {
    return structuredClone(this.post);
  },
  async updateSocialPost(_id, condition, change) {
    if (!matches(this.post, condition)) return null;
    for (const [path, value] of Object.entries(change.$set || {}))
      setPath(this.post, path, value);
    return structuredClone(this.post);
  },
  async claimDueYoutube(now, lockUntil) {
    const y = this.post.youtube;
    if (!y) return null;
    const due =
      (["pending", "processing"].includes(y.state) && y.nextAttemptAt <= now) ||
      (y.state === "publishing" && y.lockedUntil < now);
    if (!due) return null;
    y.state = "publishing";
    y.lockedUntil = lockUntil;
    y.attempts = (y.attempts || 0) + 1;
    return structuredClone(this.post);
  },
});

const youtubeApi = (overrides = {}) => {
  const calls = { start: 0, bytes: [], status: 0, get: 0 };
  let uploadStatus = "processed";
  return {
    calls,
    setUploadStatus: (value) => {
      uploadStatus = value;
    },
    async startUpload(_token, args) {
      calls.start += 1;
      calls.lastStart = args;
      return `https://upload.example/session-${calls.start}`;
    },
    async uploadBytes(_token, url, buffer, offset) {
      calls.bytes.push({ url, offset, length: buffer.length - offset });
      return {
        done: true,
        video: { id: "yt-video-1", status: { uploadStatus: "uploaded" } },
      };
    },
    async uploadStatus() {
      calls.status += 1;
      return { done: false, next: 10 };
    },
    async getVideo(_token, id) {
      calls.get += 1;
      return {
        id,
        status: { uploadStatus, privacyStatus: "private" },
        processingDetails: {
          processingStatus:
            uploadStatus === "processed" ? "succeeded" : "processing",
        },
        snippet: { publishedAt: "2026-12-25T05:01:00.000Z" },
      };
    },
    ...overrides,
  };
};

const readyAuth = {
  async publishReadiness() {
    return { ok: true, channelId: "UC_aquakart" };
  },
  async accessToken() {
    return "ya29.test";
  },
};

const reelPost = (extra = {}) => ({
  _id: "p1",
  title: "Softener explainer",
  caption: "Soft water #AquaKart",
  status: "published",
  format: "reel",
  platforms: ["instagram", "youtube"],
  youtubeOnPublish: true,
  publishing: { instagram: { status: "published", externalId: "ig-1" } },
  threads: { state: "published", mediaId: "th-1" },
  reel: {
    render: { video: { url: "https://res.cloudinary.example/reel.mp4" } },
    external: { language: "te", preBranded: true },
  },
  ...extra,
});

const publisherFor = (store, api, { downloads = [], notes = [] } = {}) => {
  let now = new Date("2026-12-25T05:00:00.000Z");
  const publisher = createYoutubePublisher({
    store,
    api,
    auth: readyAuth,
    download: async (url) => {
      downloads.push(url);
      return VIDEO;
    },
    clock: () => now,
    notify: async (note) => notes.push(note.type),
    log: quiet,
  });
  return {
    publisher,
    advance: (ms) => {
      now = new Date(now.getTime() + ms);
    },
  };
};

test("YouTube publish: the Reel's MP4 is uploaded unchanged with its metadata; session saved first; processed = published with a Shorts link", async () => {
  const store = publishStore(reelPost());
  const api = youtubeApi();
  const downloads = [];
  const notes = [];
  const { publisher } = publisherFor(store, api, { downloads, notes });
  await publisher.queue("p1", { enabled: true });
  await publisher.queue("p1", { enabled: true });
  assert.equal(store.post.youtube.state, "pending", "queued once");
  // The session URL is saved before any byte is sent.
  const upload = api.uploadBytes;
  api.uploadBytes = async (...args) => {
    assert.equal(
      store.post.youtube.sessionUrl,
      "https://upload.example/session-1",
    );
    return upload(...args);
  };
  const summary = await publisher.publishDue();
  assert.equal(summary.published, 1);
  assert.deepEqual(downloads, ["https://res.cloudinary.example/reel.mp4"]);
  assert.equal(
    api.calls.bytes[0].length,
    VIDEO.length,
    "the whole file, as stored",
  );
  assert.equal(api.calls.lastStart.bytes, VIDEO.length);
  assert.equal(api.calls.lastStart.metadata.snippet.defaultLanguage, "te");
  assert.equal(
    api.calls.lastStart.metadata.status.containsSyntheticMedia,
    true,
  );
  const view = youtubeView(store.post);
  assert.equal(view.state, "published");
  assert.equal(view.videoId, "yt-video-1");
  assert.equal(view.url, "https://www.youtube.com/shorts/yt-video-1");
  assert.ok(
    !JSON.stringify(view).includes("upload.example"),
    "no session URL in views",
  );
  assert.deepEqual(notes, ["youtube_published"]);
  // Instagram and Threads are untouched.
  assert.deepEqual(store.post.publishing, {
    instagram: { status: "published", externalId: "ig-1" },
  });
  assert.equal(store.post.threads.state, "published");
  // Nothing more to do: never uploaded twice.
  assert.equal((await publisher.publishDue()).published, 0);
  assert.equal(api.calls.start, 1);
});

test("YouTube publish: still processing waits and re-checks without uploading again; a lost response resumes the saved session", async () => {
  const store = publishStore(reelPost());
  const api = youtubeApi();
  api.setUploadStatus("uploaded");
  const { publisher, advance } = publisherFor(store, api);
  await publisher.queue("p1", { enabled: true });
  let summary = await publisher.publishDue();
  assert.equal(summary.processing, 1);
  assert.equal(store.post.youtube.state, "processing");
  assert.equal(store.post.youtube.videoId, "yt-video-1");
  assert.equal(store.post.youtube.lastError, null);
  api.setUploadStatus("processed");
  advance(3 * 60 * 1000);
  summary = await publisher.publishDue();
  assert.equal(summary.published, 1);
  assert.equal(api.calls.start, 1, "one upload session");
  assert.equal(api.calls.bytes.length, 1, "bytes sent once");

  // A crash after the session was saved: the next try asks that session and
  // sends only the missing bytes.
  const crashed = publishStore(
    reelPost({
      youtube: {
        state: "pending",
        attempts: 1,
        nextAttemptAt: new Date(0),
        sessionUrl: "https://upload.example/saved",
      },
    }),
  );
  const api2 = youtubeApi();
  const second = publisherFor(crashed, api2);
  await second.publisher.publishDue();
  assert.equal(api2.calls.start, 0, "no new session");
  assert.deepEqual(api2.calls.bytes, [
    {
      url: "https://upload.example/saved",
      offset: 10,
      length: VIDEO.length - 10,
    },
  ]);
  assert.equal(crashed.post.youtube.state, "published");

  // The session finished before the crash: the video is taken from it.
  const finished = publishStore(
    reelPost({
      youtube: {
        state: "pending",
        attempts: 1,
        nextAttemptAt: new Date(0),
        sessionUrl: "https://upload.example/done",
      },
    }),
  );
  const api3 = youtubeApi({
    async uploadStatus() {
      return { done: true, video: { id: "yt-from-session" } };
    },
  });
  await publisherFor(finished, api3).publisher.publishDue();
  assert.equal(
    api3.calls.start + api3.calls.bytes.length,
    0,
    "nothing uploaded again",
  );
  assert.equal(finished.post.youtube.videoId, "yt-from-session");
});

test("YouTube publish: quota waits an hour; permanent failures stop; a retry never re-uploads a video YouTube has; rejected uploads start fresh", async () => {
  const store = publishStore(reelPost());
  const api = youtubeApi({
    async startUpload() {
      throw Object.assign(new Error("quota"), {
        code: "YOUTUBE_QUOTA_EXCEEDED",
        retryable: true,
      });
    },
  });
  const notes = [];
  const { publisher } = publisherFor(store, api, { notes });
  await publisher.queue("p1", { enabled: true });
  const summary = await publisher.publishDue();
  assert.equal(summary.retrying, 1);
  assert.equal(store.post.youtube.state, "pending");
  assert.equal(
    store.post.youtube.nextAttemptAt.getTime() -
      new Date("2026-12-25T05:00:00.000Z").getTime(),
    60 * 60 * 1000,
  );
  assert.equal(store.post.youtube.lastError.code, "YOUTUBE_QUOTA_EXCEEDED");

  // Not connected: fails at once (no retries), Instagram untouched.
  const offline = publishStore(reelPost());
  const offlinePublisher = createYoutubePublisher({
    store: offline,
    api: youtubeApi(),
    auth: {
      async publishReadiness() {
        return {
          ok: false,
          code: "YOUTUBE_NOT_CONNECTED",
          message: "not connected",
        };
      },
    },
    download: async () => VIDEO,
    notify: async (n) => notes.push(n.type),
    log: quiet,
  });
  await offlinePublisher.queue("p1", { enabled: true });
  await offlinePublisher.publishDue();
  assert.equal(offline.post.youtube.state, "failed");
  assert.equal(offline.post.youtube.lastError.code, "YOUTUBE_NOT_CONNECTED");
  assert.ok(notes.includes("youtube_failed"));
  assert.equal(offline.post.publishing.instagram.status, "published");

  // A failed post that already has a video id: retry only verifies it.
  const uploaded = publishStore(
    reelPost({
      youtube: {
        state: "failed",
        videoId: "yt-kept",
        uploadStatus: "uploaded",
      },
    }),
  );
  const api2 = youtubeApi();
  const p2 = publisherFor(uploaded, api2).publisher;
  await p2.retry("p1");
  assert.equal(uploaded.post.youtube.videoId, "yt-kept");
  await p2.publishDue();
  assert.equal(api2.calls.start, 0, "not uploaded again");
  assert.equal(uploaded.post.youtube.state, "published");

  // YouTube rejected it: a retry is a new upload.
  const rejected = publishStore(
    reelPost({
      youtube: { state: "failed", videoId: "yt-bad", uploadStatus: "rejected" },
    }),
  );
  const api3 = youtubeApi();
  const p3 = publisherFor(rejected, api3).publisher;
  await p3.retry("p1");
  assert.equal(rejected.post.youtube.videoId, null);
  await p3.publishDue();
  assert.equal(api3.calls.start, 1);
  await assert.rejects(p3.retry("p1"), { code: "YOUTUBE_NOT_RETRYABLE" });
});

test("YouTube publish: a video YouTube rejects is failed with its reason, not retried", async () => {
  const store = publishStore(reelPost());
  const api = youtubeApi({
    async getVideo(_t, id) {
      return {
        id,
        status: { uploadStatus: "rejected", rejectionReason: "duplicate" },
      };
    },
  });
  const { publisher } = publisherFor(store, api);
  await publisher.queue("p1", { enabled: true });
  await publisher.publishDue();
  assert.equal(store.post.youtube.state, "failed");
  assert.equal(store.post.youtube.lastError.code, "YOUTUBE_REJECTED");
  assert.match(store.post.youtube.lastError.message, /duplicate/);
  assert.equal(store.post.youtube.lastError.retryable, false);
});

// --- Destinations and the scheduler -----------------------------------------

test("destinations: YouTube only for Reels; instagram can be left out for Threads / YouTube; cleanup waits for YouTube", () => {
  assert.equal(
    youtubeWanted({ format: "reel", platforms: ["instagram", "youtube"] }),
    true,
  );
  assert.equal(
    youtubeWanted({ format: "image", platforms: ["youtube"] }),
    false,
  );
  assert.equal(
    youtubeWanted({
      format: "reel",
      platforms: ["youtube"],
      youtubeOnPublish: false,
    }),
    false,
  );
  assert.equal(instagramWanted({ platforms: ["youtube"] }), false);
  assert.equal(
    instagramWanted({ platforms: ["facebook"] }),
    true,
    "older posts unchanged",
  );
  assert.equal(instagramWanted({}), true);
  const blockers = publishBlockers(
    { status: "approved", format: "reel", platforms: ["youtube"], reel: {} },
    { instagramConfigured: false },
  );
  assert.ok(
    !blockers.some((b) =>
      ["PLATFORM_NOT_SUPPORTED", "INSTAGRAM_NOT_CONFIGURED"].includes(b.code),
    ),
  );
  const published = {
    status: "published",
    format: "reel",
    story: { state: "verified" },
    threads: { state: "published" },
  };
  assert.equal(
    destinationsDone({ ...published, youtube: { state: "processing" } }),
    false,
  );
  assert.equal(
    destinationsDone({ ...published, youtube: { state: "published" } }),
    true,
  );
  assert.equal(
    destinationsDone(published),
    true,
    "older posts: no YouTube state",
  );
});

const schedulerStore = (post) => ({
  ...publishStore(post),
  async claimDuePublish(now, lockUntil) {
    const s = this.post.publishSchedule;
    if (s?.state !== "scheduled" || s.nextAttemptAt > now) return null;
    s.state = "publishing";
    s.lockedUntil = lockUntil;
    s.attempts = (s.attempts || 0) + 1;
    return structuredClone(this.post);
  },
});

test("scheduler: YouTube is queued when publishing starts, so an Instagram failure doesn't stop it; YouTube-only Reels skip Instagram", async () => {
  const approved = (platforms) => ({
    _id: "p1",
    title: "Reel",
    caption: "c",
    status: "approved",
    format: "reel",
    platforms,
    review: { decision: "approved" },
    reel: {
      ready: true,
      render: { status: "ready", video: { url: "https://x.example/v.mp4" } },
    },
    publishSchedule: {
      state: "scheduled",
      mode: "now",
      attempts: 0,
      nextAttemptAt: new Date(0),
    },
  });
  const started = [];
  const after = [];
  const make = (store, publishSocialPost) =>
    createPublishScheduler({
      store,
      socialTools: { publishSocialPost },
      config: { instagram: { configured: true } },
      afterPublished: async (id) => after.push(id),
      onPublishStart: async (id) => started.push(id),
      log: quiet,
    });

  // Instagram fails for good: YouTube was already queued.
  const failing = schedulerStore(approved(["instagram", "youtube"]));
  const failingScheduler = make(failing, async () => {
    throw Object.assign(new Error("bad media"), { code: "INSTAGRAM_REJECTED" });
  });
  await failingScheduler.publishDue();
  assert.deepEqual(started, ["p1"]);
  assert.equal(failing.post.publishSchedule.state, "failed");

  // YouTube only: Instagram isn't called; the post counts as published.
  started.length = 0;
  let instagramCalls = 0;
  const only = schedulerStore(approved(["youtube"]));
  const summary = await make(only, async () => {
    instagramCalls += 1;
  }).publishDue();
  assert.equal(instagramCalls, 0);
  assert.equal(summary.published, 1);
  assert.equal(only.post.status, "published");
  assert.equal(only.post.publishing.instagram.status, "skipped");
  assert.deepEqual(started, ["p1"]);
  assert.deepEqual(after, ["p1"]);
});
