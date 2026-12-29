import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import {
  threadsImageUrl,
  threadsMediaFor,
  threadsText,
} from "../src/social/threadsText.js";
import {
  createThreadsAuth,
  fingerprint,
  RENEW_BEFORE_MS,
} from "../src/social/meta/threadsAuth.js";
import { readThreadsConfig } from "../src/social/meta/config.js";
import { createThreadsGraph } from "../src/social/meta/threadsGraph.js";
import { createMetaOAuth, crmReturnUrl } from "../src/social/meta/oauth.js";
import {
  createMetaAppCallbacks,
  verifySignedRequest,
} from "../src/social/meta/appCallbacks.js";
import { createMetaOAuthCallbackRouter } from "../src/routes/socialMetaOAuth.js";
import { createThreadsPublisher } from "../src/social/threadsPublisher.js";
import { destinationsDone } from "../src/social/cleanup.js";
import { threadsView, threadsWanted } from "../src/social/views.js";
import { sanitizeText } from "../src/services/mcp/metaErrors.js";

// Threads: caption/media limits, token verification and renewal (aqua-env
// update only after a verified refresh), the shared OAuth callback, Meta's
// deauthorize / data deletion callbacks, the cross-post publisher's
// never-twice rules, and cleanup waiting for Threads. Meta, MongoDB and
// aqua-env are in-memory fakes; nothing leaves the process.

const NOW = new Date("2026-12-16T06:00:00Z");
const TOKEN = `THAAold${"a".repeat(80)}`;
const FRESH = `THAAnew${"b".repeat(80)}`;
const TH_ID = "26074562391234567";
const APP = "1234567890123456";
const TH_SECRET = "threads-secret-0123456789abcdef";
const META_SECRET = "meta-secret-0123456789abcdef0000";

const capture = () => {
  const lines = [];
  const push = (...args) => lines.push(args.join(" "));
  return { lines, log: { info: push, warn: push, error: push, log: push } };
};

const get = (obj, path) =>
  path.split(".").reduce((value, key) => value?.[key], obj);
const setPath = (obj, path, value) => {
  const keys = path.split(".");
  let target = obj;
  for (const key of keys.slice(0, -1)) {
    if (!target[key] || typeof target[key] !== "object") target[key] = {};
    target = target[key];
  }
  target[keys.at(-1)] = value;
};
const matches = (row, filter) =>
  Object.entries(filter).every(([key, want]) => {
    if (key === "$or") return want.some((f) => matches(row, f));
    const have = get(row, key);
    if (want && typeof want === "object" && !(want instanceof Date)) {
      if ("$lt" in want) return have != null && have < want.$lt;
      if ("$lte" in want) return have != null && have <= want.$lte;
      if ("$exists" in want) return (have !== undefined) === want.$exists;
    }
    if (want === null) return have == null;
    return String(have) === String(want);
  });

const connectionModel = (rows = []) => ({
  rows,
  async findOne(filter) {
    const row = rows.find((r) => matches(r, filter));
    return row ? { ...row } : null;
  },
  async updateOne(filter, update, options = {}) {
    let row = rows.find((r) => matches(r, filter));
    if (!row && options.upsert) {
      row = { ...(update.$setOnInsert || {}), platform: filter.platform };
      rows.push(row);
    }
    if (row) Object.assign(row, update.$set);
    return { matchedCount: row ? 1 : 0, modifiedCount: row ? 1 : 0 };
  },
  async findOneAndUpdate(filter, update) {
    const row = rows.find((r) => matches(r, filter));
    if (!row) return null;
    Object.assign(row, update.$set);
    return { ...row };
  },
});

const envStoreFake = (env) => ({
  writes: [],
  removed: [],
  async set(name, input) {
    this.writes.push({ name, secret: input.secret });
    env[name] = input.value;
    return {};
  },
  async remove(name) {
    this.removed.push(name);
    delete env[name];
    return {};
  },
});

// A fake Threads Graph: accounts by token, refresh/debug answers.
const fakeGraph = ({
  accounts = {},
  debug = {},
  refreshTo,
  failRefresh,
} = {}) => ({
  calls: [],
  async me(token) {
    this.calls.push("me");
    const account = accounts[token];
    if (!account)
      throw Object.assign(new Error("bad"), { code: "THREADS_TOKEN_INVALID" });
    return account;
  },
  async debugToken(token) {
    this.calls.push("debug");
    if (!debug[token]) throw new Error("not supported");
    return { data: debug[token] };
  },
  async refresh() {
    this.calls.push("refresh");
    if (failRefresh)
      throw Object.assign(new Error("too new"), {
        code: "META_REQUEST_REJECTED",
      });
    return {
      access_token: refreshTo,
      token_type: "bearer",
      expires_in: 5184000,
    };
  },
  async exchangeCode() {
    this.calls.push("exchange");
    return { access_token: "short-token", user_id: TH_ID };
  },
  async exchangeLongLived() {
    this.calls.push("long");
    return { access_token: FRESH, expires_in: 5184000 };
  },
});

const threadsEnv = (overrides = {}) => ({
  THREADS_APP_ID: APP,
  THREADS_APP_SECRET: TH_SECRET,
  THREADS_REDIRECT_URI: "https://api.aquakart.co.in/v1/social/meta/callback",
  THREADS_ACCESS_TOKEN: TOKEN,
  ...overrides,
});

const makeAuth = ({
  env = threadsEnv(),
  graph,
  rows = [],
  now = () => NOW,
} = {}) => {
  const Connection = connectionModel(rows);
  const envStore = envStoreFake(env);
  const { lines, log } = capture();
  const auth = createThreadsAuth({
    getConfig: () => readThreadsConfig(env),
    graph,
    Connection,
    envStore,
    now,
    log,
  });
  return { auth, Connection, envStore, env, lines };
};

// --- caption and media -------------------------------------------------

test("threads text: the Instagram reel link becomes the Threads link", () => {
  assert.equal(
    threadsText("Details: https://aquakart.co.in/r/i/270102a\n#water").text,
    "Details: https://aquakart.co.in/r/t/270102a\n#water",
  );
  for (const other of [
    "https://aquakart.co.in/r/270102a",
    "https://aquakart.co.in/r/y/270102a",
    "https://notaquakart.co.in/r/i/270102a",
    "https://aquakart.co.in/r/i/index",
  ])
    assert.equal(threadsText(other).text, other);
});

test("caption: unchanged when it fits, hashtags dropped first, then cut at a word", () => {
  assert.deepEqual(threadsText("  Soft water at home.  "), {
    text: "Soft water at home.",
    shortened: false,
  });
  const body = "Hard water leaves scale on taps. ".repeat(13).trim(); // ~428
  const tags = Array.from({ length: 20 }, (_, i) => `#water${i}`).join(" ");
  const { text, shortened } = threadsText(`${body}\n\n${tags}`);
  assert.equal(shortened, true);
  assert.ok(Array.from(text).length <= 500);
  assert.ok(text.startsWith(body));
  assert.match(text, /#water0/);
  assert.doesNotMatch(text, /#water19/);

  const long = threadsText("word ".repeat(200));
  assert.ok(Array.from(long.text).length <= 500);
  assert.ok(long.text.endsWith("…"));
  assert.doesNotMatch(long.text, /wor…$/);

  const emoji = threadsText("💧".repeat(600));
  assert.ok(Array.from(emoji.text).length <= 500);
});

test("media: JPEG/PNG used as is; WebP or > 8 MB gets a JPEG delivery URL; Reels send the video", () => {
  const base = "https://res.cloudinary.com/demo/image/upload/v1/Blogs/mcp_x";
  assert.equal(
    threadsImageUrl({ imageUrl: `${base}.jpg`, format: "jpg", bytes: 900000 }),
    `${base}.jpg`,
  );
  assert.equal(
    threadsImageUrl({ imageUrl: `${base}.webp`, format: "webp" }),
    "https://res.cloudinary.com/demo/image/upload/f_jpg,q_auto:good,w_1440,c_limit/v1/Blogs/mcp_x.webp",
  );
  assert.match(
    threadsImageUrl({ imageUrl: `${base}.png`, format: "png", bytes: 9e6 }),
    /f_jpg/,
  );
  assert.deepEqual(
    threadsMediaFor({
      format: "reel",
      reel: { render: { video: { url: "https://res.cloudinary.com/v.mp4" } } },
    }),
    { mediaType: "VIDEO", videoUrl: "https://res.cloudinary.com/v.mp4" },
  );
  assert.equal(threadsMediaFor({ format: "image", media: {} }), null);
});

test("Threads tokens and client secrets are redacted from stored error texts", () => {
  const text = sanitizeText(`bad ${TOKEN} client_secret=${TH_SECRET}&x=1`);
  assert.doesNotMatch(text, /THAAold|threads-secret/);
});

// --- token verification and renewal ----------------------------------

test("the stored token is verified without a new login: account id and username recorded, no token logged", async () => {
  const graph = fakeGraph({
    accounts: { [TOKEN]: { id: TH_ID, username: "aquakart" } },
    debug: {
      [TOKEN]: {
        is_valid: true,
        scopes: ["threads_basic", "threads_content_publish"],
        expires_at: Math.floor(NOW.getTime() / 1000) + 40 * 86400,
        issued_at: Math.floor(NOW.getTime() / 1000) - 20 * 86400,
      },
    },
  });
  const { auth, Connection, envStore, lines } = makeAuth({ graph });
  const status = await auth.test();
  assert.equal(status.connection.accountId, TH_ID);
  assert.equal(status.connection.username, "aquakart");
  assert.equal(status.connection.lastCheckOk, true);
  assert.equal(status.connection.tokenFingerprint, fingerprint(TOKEN));
  assert.equal(
    status.connection.expiresAt,
    new Date(NOW.getTime() + 40 * 86400000).toISOString(),
  );
  assert.equal(status.tokenStored, true);
  assert.equal(envStore.writes.length, 0, "verifying never rewrites the token");
  assert.equal(Connection.rows[0].platform, "threads");
  assert.ok(!JSON.stringify(status).includes(TOKEN));
  assert.ok(lines.every((l) => !l.includes(TOKEN)));
  assert.deepEqual(await auth.publishReadiness(), { ok: true, userId: TH_ID });
  // Already checked: no second call.
  graph.calls.length = 0;
  assert.deepEqual(await auth.verifyIfNeeded(), { checked: false });
  assert.equal(graph.calls.length, 0);
});

test("a token for another account, missing scopes or an invalid token is recorded as a failed check", async () => {
  const graph = fakeGraph({
    accounts: { [TOKEN]: { id: "999", username: "other" } },
  });
  const { auth } = makeAuth({
    graph,
    env: threadsEnv({ THREADS_USER_ID: TH_ID }),
  });
  let status = await auth.test();
  assert.equal(status.connection.lastCheckOk, false);
  assert.match(status.connection.lastError, /wrong_account/);
  assert.equal((await auth.publishReadiness()).code, "THREADS_NOT_VERIFIED");

  const scoped = makeAuth({
    graph: fakeGraph({
      accounts: { [TOKEN]: { id: TH_ID } },
      debug: { [TOKEN]: { is_valid: true, scopes: ["threads_basic"] } },
    }),
  });
  status = await scoped.auth.test();
  assert.match(status.connection.lastError, /missing_permissions/);

  const invalid = makeAuth({ graph: fakeGraph() });
  status = await invalid.auth.test();
  assert.match(status.connection.lastError, /token_invalid/);
  const none = makeAuth({
    graph: fakeGraph(),
    env: threadsEnv({ THREADS_ACCESS_TOKEN: "" }),
  });
  await assert.rejects(() => none.auth.test(), { code: "NOT_CONNECTED" });
});

test("renewal: not due far from expiry; when due the new token is verified, saved encrypted and used at once", async () => {
  const graph = fakeGraph({
    accounts: {
      [TOKEN]: { id: TH_ID, username: "aquakart" },
      [FRESH]: { id: TH_ID, username: "aquakart" },
    },
    refreshTo: FRESH,
  });
  const rows = [
    {
      platform: "threads",
      accountId: TH_ID,
      tokenFingerprint: fingerprint(TOKEN),
      lastCheckOk: true,
      expiresAt: new Date(NOW.getTime() + RENEW_BEFORE_MS + 86400000),
    },
  ];
  const { auth, envStore, env, Connection, lines } = makeAuth({ graph, rows });
  assert.equal((await auth.renew()).reason, "not_due");
  assert.equal(graph.calls.includes("refresh"), false);

  rows[0].expiresAt = new Date(NOW.getTime() + 5 * 86400000);
  const result = await auth.renew();
  assert.equal(result.renewed, true);
  assert.deepEqual(envStore.writes, [
    { name: "THREADS_ACCESS_TOKEN", secret: true },
  ]);
  assert.equal(env.THREADS_ACCESS_TOKEN, FRESH);
  const row = Connection.rows[0];
  assert.equal(row.tokenFingerprint, fingerprint(FRESH));
  assert.equal(row.refreshLockedUntil, null);
  assert.equal(row.lastRefreshError, null);
  assert.equal(
    row.expiresAt.toISOString(),
    new Date(NOW.getTime() + 5184000 * 1000).toISOString(),
  );
  assert.ok(lines.every((l) => !l.includes(FRESH) && !l.includes(TOKEN)));
  assert.deepEqual(await auth.publishReadiness(), { ok: true, userId: TH_ID });
});

test("renewal keeps the working token when Meta refuses, or the new token is for another account, or a lease is held", async () => {
  const rows = () => [
    {
      platform: "threads",
      accountId: TH_ID,
      tokenFingerprint: fingerprint(TOKEN),
      lastCheckOk: true,
      expiresAt: new Date(NOW.getTime() + 86400000 * 3),
    },
  ];
  const refused = makeAuth({
    graph: fakeGraph({ failRefresh: true }),
    rows: rows(),
  });
  const r1 = await refused.auth.renew();
  assert.equal(r1.renewed, false);
  assert.equal(refused.env.THREADS_ACCESS_TOKEN, TOKEN);
  assert.equal(refused.envStore.writes.length, 0);
  assert.match(
    refused.Connection.rows[0].lastRefreshError,
    /META_REQUEST_REJECTED/,
  );
  // A failed renewal waits before trying again (unless forced).
  assert.equal((await refused.auth.renew()).reason, "retry_later");

  const other = makeAuth({
    graph: fakeGraph({
      accounts: { [FRESH]: { id: "555" } },
      refreshTo: FRESH,
    }),
    rows: rows(),
  });
  const r2 = await other.auth.renew();
  assert.equal(r2.reason, "verify_failed");
  assert.equal(other.env.THREADS_ACCESS_TOKEN, TOKEN);
  assert.equal(other.envStore.writes.length, 0);

  const locked = rows();
  locked[0].refreshLockedUntil = new Date(NOW.getTime() + 60000);
  const busy = makeAuth({
    graph: fakeGraph({ refreshTo: FRESH }),
    rows: locked,
  });
  assert.equal((await busy.auth.renew()).reason, "locked");
});

// --- OAuth through the shared callback --------------------------------

const stateModel = () => {
  const rows = [];
  return {
    rows,
    async create(doc) {
      rows.push({ usedAt: null, ...doc });
    },
    async findOneAndUpdate(filter, update) {
      const row = rows.find(
        (r) =>
          r.stateHash === filter.stateHash && !r.usedAt && r.expiresAt > NOW,
      );
      if (!row) return null;
      Object.assign(row, update.$set);
      return { ...row };
    },
    async findOne(filter) {
      return rows.find((r) => r.stateHash === filter.stateHash) || null;
    },
  };
};

test("Threads OAuth reuses /callback: threads.net authorize URL, long-lived token stored after checks, CRM told platform=threads", async () => {
  const env = threadsEnv({ THREADS_ACCESS_TOKEN: "" });
  const graph = fakeGraph({
    accounts: { [FRESH]: { id: TH_ID, username: "aquakart" } },
  });
  const { auth, Connection, envStore } = makeAuth({ graph, env });
  const State = stateModel();
  const oauth = createMetaOAuth({
    getConfig: () => ({
      appId: "1",
      configId: "2",
      appSecret: "s",
      redirectUri: "https://api.aquakart.co.in/v1/social/meta/callback",
      instagram: {},
    }),
    getInstagramConfig: () => ({
      apiVersion: "v23.0",
      userId: "17841448664063890",
    }),
    State,
    Connection,
    envStore,
    threads: auth,
    now: () => NOW,
    log: capture().log,
  });
  const { authorizeUrl } = await oauth.authorize({
    platform: "threads",
    returnTo: "https://admin.aquakart.co.in",
  });
  const url = new URL(authorizeUrl);
  assert.equal(url.origin, "https://threads.net");
  assert.equal(url.pathname, "/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), APP);
  assert.equal(
    url.searchParams.get("scope"),
    "threads_basic,threads_content_publish",
  );
  assert.equal(State.rows[0].platform, "threads");
  const state = url.searchParams.get("state");

  const { location } = await oauth.handleCallback({ state, code: "abc" });
  const back = new URL(location);
  assert.equal(back.searchParams.get("meta"), "connected");
  assert.equal(back.searchParams.get("platform"), "threads");
  assert.deepEqual(envStore.writes, [
    { name: "THREADS_ACCESS_TOKEN", secret: true },
  ]);
  assert.equal(env.THREADS_ACCESS_TOKEN, FRESH);
  assert.equal(Connection.rows[0].accountId, TH_ID);
  assert.deepEqual(graph.calls.slice(0, 2), ["exchange", "long"]);
  // Replay refused; Instagram's return URL is unchanged (no platform).
  const replay = new URL(
    (await oauth.handleCallback({ state, code: "abc" })).location,
  );
  assert.equal(replay.searchParams.get("reason"), "replayed_state");
  assert.equal(
    new URL(crmReturnUrl(null, { meta: "connected" })).searchParams.get(
      "platform",
    ),
    null,
  );
});

test("Threads OAuth refuses a token for another account and keeps the stored one", async () => {
  const env = threadsEnv({ THREADS_USER_ID: TH_ID });
  const graph = fakeGraph({ accounts: { [FRESH]: { id: "42" } } });
  const { auth, Connection, envStore } = makeAuth({ graph, env });
  const State = stateModel();
  const oauth = createMetaOAuth({
    getConfig: () => ({ instagram: {} }),
    getInstagramConfig: () => ({ apiVersion: "v23.0" }),
    State,
    Connection,
    envStore,
    threads: auth,
    now: () => NOW,
    log: capture().log,
  });
  const { authorizeUrl } = await oauth.authorize({ platform: "threads" });
  const state = new URL(authorizeUrl).searchParams.get("state");
  const back = new URL(
    (await oauth.handleCallback({ state, code: "c" })).location,
  );
  assert.equal(back.searchParams.get("reason"), "wrong_account");
  assert.equal(env.THREADS_ACCESS_TOKEN, TOKEN);
  assert.equal(envStore.writes.length, 0);
});

test("Threads Graph client: token sent to graph.threads.net only, errors mapped, nothing token-like in messages", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url).includes("/threads_publish"))
      return new Response(
        JSON.stringify({ error: { code: 190, message: `bad ${TOKEN}` } }),
        { status: 400 },
      );
    return new Response(JSON.stringify({ id: "c1" }), { status: 200 });
  };
  const graph = createThreadsGraph({
    getConfig: () => readThreadsConfig(threadsEnv()),
    fetchImpl,
  });
  assert.equal(
    await graph.createContainer({
      userId: TH_ID,
      mediaType: "IMAGE",
      imageUrl: "https://x/y.jpg",
      text: "hi",
    }),
    "c1",
  );
  assert.equal(
    requests[0].url,
    `https://graph.threads.net/v1.0/${TH_ID}/threads`,
  );
  const body = new URLSearchParams(requests[0].init.body);
  assert.equal(body.get("media_type"), "IMAGE");
  assert.equal(body.get("access_token"), TOKEN);
  await assert.rejects(
    () => graph.publishContainer({ userId: TH_ID, containerId: "c1" }),
    (error) =>
      error.code === "THREADS_TOKEN_INVALID" && !error.message.includes(TOKEN),
  );
});

// --- deauthorize and data deletion -------------------------------------

const sign = (payload, secret) => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(body)
    .digest("base64url");
  return `${sig}.${body}`;
};

test("signed_request: the secret that verifies names the app; bad, stale or malformed requests are refused", () => {
  const secrets = [
    { platform: "instagram", secret: META_SECRET },
    { platform: "threads", secret: TH_SECRET },
  ];
  const nowS = Math.floor(NOW.getTime() / 1000);
  const payload = { algorithm: "HMAC-SHA256", issued_at: nowS, user_id: TH_ID };
  assert.equal(
    verifySignedRequest(sign(payload, TH_SECRET), secrets, { nowS }).platform,
    "threads",
  );
  assert.equal(
    verifySignedRequest(sign(payload, META_SECRET), secrets, { nowS }).platform,
    "instagram",
  );
  assert.throws(
    () => verifySignedRequest(sign(payload, "wrong-secret"), secrets, { nowS }),
    { code: "INVALID_SIGNATURE" },
  );
  assert.throws(
    () =>
      verifySignedRequest(
        sign({ ...payload, issued_at: nowS - 3 * 86400 }, TH_SECRET),
        secrets,
        { nowS },
      ),
    { code: "STALE_SIGNED_REQUEST" },
  );
  assert.throws(() => verifySignedRequest("nodot", secrets, { nowS }), {
    code: "INVALID_SIGNED_REQUEST",
  });
  assert.throws(
    () =>
      verifySignedRequest(
        sign({ ...payload, algorithm: "none" }, TH_SECRET),
        secrets,
        { nowS },
      ),
    { code: "INVALID_SIGNED_REQUEST" },
  );
});

const recordModel = () => {
  const rows = [];
  return {
    rows,
    async create(doc) {
      const row = { _id: `r${rows.length}`, ...doc };
      rows.push(row);
      return row;
    },
    async updateOne(filter, update) {
      const row = rows.find((r) => r._id === filter._id);
      if (row) Object.assign(row, update.$set);
    },
    async findOne(filter) {
      return (
        rows.find(
          (r) =>
            r.kind === filter.kind &&
            r.confirmationCode === filter.confirmationCode,
        ) || null
      );
    },
  };
};

const callbackApp = async ({ env, connections }) => {
  const Connection = connectionModel(connections);
  const Record = recordModel();
  const envStore = envStoreFake(env);
  const deleted = [];
  const callbacks = createMetaAppCallbacks({
    getSecrets: () => [
      { platform: "instagram", secret: META_SECRET },
      { platform: "threads", secret: TH_SECRET },
    ],
    Record,
    Connection,
    WebhookEvent: {
      async deleteMany(filter) {
        deleted.push(filter);
        return { deletedCount: 2 };
      },
    },
    envStore,
    statusUrl: (code) =>
      `https://api.aquakart.co.in/v1/social/meta/data-deletion/status?code=${code}`,
    now: () => NOW,
    log: capture().log,
  });
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(
    "/v1/social/meta",
    createMetaOAuthCallbackRouter({
      getCallbacks: async () => callbacks,
      getService: async () => ({}),
    }),
  );
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1/social/meta`;
  return { server, base, Connection, Record, envStore, deleted };
};

const form = (signedRequest) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ signed_request: signedRequest }),
});

test("data deletion for the connected Threads account: token removed, connection cleared, { url, confirmation_code } and a status page", async () => {
  const env = threadsEnv();
  const ctx = await callbackApp({
    env,
    connections: [
      {
        platform: "threads",
        accountId: TH_ID,
        username: "aquakart",
        lastCheckOk: true,
      },
    ],
  });
  try {
    const nowS = Math.floor(NOW.getTime() / 1000);
    const response = await fetch(
      `${ctx.base}/data-deletion`,
      form(
        sign(
          { algorithm: "HMAC-SHA256", issued_at: nowS, user_id: TH_ID },
          TH_SECRET,
        ),
      ),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.confirmation_code, /^AQ[A-Z0-9_-]+$/);
    assert.equal(
      body.url,
      `https://api.aquakart.co.in/v1/social/meta/data-deletion/status?code=${body.confirmation_code}`,
    );
    assert.deepEqual(ctx.envStore.removed, ["THREADS_ACCESS_TOKEN"]);
    assert.equal(env.THREADS_ACCESS_TOKEN, undefined);
    assert.equal(ctx.Connection.rows[0].accountId, null);
    assert.equal(ctx.Connection.rows[0].username, null);
    assert.ok(ctx.Connection.rows[0].deauthorizedAt);
    const record = ctx.Record.rows[0];
    assert.equal(record.status, "completed");
    assert.ok(
      !JSON.stringify(record).includes(TH_ID),
      "only a hash of the user id is kept",
    );

    const status = await fetch(
      `${ctx.base}/data-deletion/status?code=${body.confirmation_code}&format=json`,
    );
    assert.equal((await status.json()).status.status, "completed");
    const page = await fetch(
      `${ctx.base}/data-deletion/status?code=${body.confirmation_code}`,
      { headers: { accept: "text/html" } },
    );
    assert.match(await page.text(), /Status: <strong>completed<\/strong>/);
    assert.equal(
      (
        await fetch(
          `${ctx.base}/data-deletion/status?code=AQNOPE1234&format=json`,
        )
      ).status,
      404,
    );

    const bad = await fetch(
      `${ctx.base}/data-deletion`,
      form(sign({ algorithm: "HMAC-SHA256", user_id: TH_ID }, "nope")),
    );
    assert.equal(bad.status, 400);
  } finally {
    ctx.server.close();
  }
});

test("deauthorize: Threads connection stops publishing; Instagram only gets a note; other users change nothing", async () => {
  const env = threadsEnv();
  const ctx = await callbackApp({
    env,
    connections: [
      { platform: "threads", accountId: TH_ID, lastCheckOk: true },
      { platform: "instagram", accountId: "1784", lastCheckOk: true },
    ],
  });
  try {
    const nowS = Math.floor(NOW.getTime() / 1000);
    const r1 = await fetch(
      `${ctx.base}/deauthorize`,
      form(
        sign(
          { algorithm: "HMAC-SHA256", issued_at: nowS, user_id: TH_ID },
          TH_SECRET,
        ),
      ),
    );
    assert.equal(r1.status, 200);
    const threads = ctx.Connection.rows[0];
    assert.ok(threads.deauthorizedAt);
    assert.equal(threads.lastCheckOk, false);
    assert.equal(
      env.THREADS_ACCESS_TOKEN,
      TOKEN,
      "deauthorize never deletes the token",
    );

    await fetch(
      `${ctx.base}/deauthorize`,
      form(
        sign(
          { algorithm: "HMAC-SHA256", issued_at: nowS, user_id: "777" },
          META_SECRET,
        ),
      ),
    );
    const instagram = ctx.Connection.rows[1];
    assert.equal(
      instagram.lastCheckOk,
      true,
      "the Instagram token check is untouched",
    );
    assert.match(instagram.lastAttemptError, /deauthorize/);
    assert.deepEqual(
      ctx.Record.rows.map((r) => r.platform),
      ["threads", "instagram"],
    );
  } finally {
    ctx.server.close();
  }
});

// --- publishing ---------------------------------------------------------

const postStore = (post) => ({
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
  async claimDueThreads(now, lockUntil) {
    const t = this.post.threads;
    if (this.post.status !== "published" || !t) return null;
    const due =
      (t.state === "pending" && t.nextAttemptAt <= now) ||
      (t.state === "publishing" && t.lockedUntil < now);
    if (!due) return null;
    t.state = "publishing";
    t.lockedUntil = lockUntil;
    t.attempts = (t.attempts || 0) + 1;
    return structuredClone(this.post);
  },
});

const publishGraph = (overrides = {}) => ({
  calls: [],
  async createContainer(args) {
    this.calls.push(["create", args]);
    return "container-1";
  },
  async getContainer() {
    this.calls.push(["status"]);
    return { status: "FINISHED" };
  },
  async publishContainer() {
    this.calls.push(["publish"]);
    return "th-media-1";
  },
  async getMedia(id) {
    return {
      id,
      permalink: "https://www.threads.net/@aquakart/post/abc",
      timestamp: NOW.toISOString(),
    };
  },
  async recentPosts() {
    return [];
  },
  ...overrides,
});

const readyAuth = {
  publishReadiness: async () => ({ ok: true, userId: TH_ID }),
};

const publishedPost = (extra = {}) => ({
  _id: "64b000000000000000000001",
  status: "published",
  format: "image",
  title: "Soft water",
  caption: "Soft water for every home. #aquakart",
  media: {
    imageUrl: "https://res.cloudinary.com/d/image/upload/v1/a.jpg",
    format: "jpg",
    bytes: 100,
  },
  threads: {
    state: "pending",
    attempts: 0,
    nextAttemptAt: new Date(NOW.getTime() - 1000),
  },
  ...extra,
});

test("publishes the same picture and caption once, verifies it, then lets cleanup run", async () => {
  const store = postStore(publishedPost());
  const graph = publishGraph();
  const done = [];
  const notes = [];
  const publisher = createThreadsPublisher({
    store,
    graph,
    auth: readyAuth,
    clock: () => NOW,
    sleep: async () => {},
    notify: async (n) => notes.push(n.type),
    onDone: async (id) => done.push(id),
    log: capture().log,
  });
  const summary = await publisher.publishDue({ max: 3 });
  assert.deepEqual(summary, {
    published: 1,
    retrying: 0,
    failed: 0,
    uncertain: 0,
  });
  const t = store.post.threads;
  assert.equal(t.state, "published");
  assert.equal(t.mediaId, "th-media-1");
  assert.equal(t.permalink, "https://www.threads.net/@aquakart/post/abc");
  assert.equal(t.text, "Soft water for every home. #aquakart");
  assert.equal(store.post.campaign.threadsMediaId, "th-media-1");
  const create = graph.calls.find(([name]) => name === "create")[1];
  assert.deepEqual(create, {
    userId: TH_ID,
    mediaType: "IMAGE",
    imageUrl: "https://res.cloudinary.com/d/image/upload/v1/a.jpg",
    text: "Soft water for every home. #aquakart",
  });
  assert.deepEqual(done, [store.post._id]);
  assert.deepEqual(notes, ["threads_published"]);
  assert.equal(graph.calls.filter(([n]) => n === "publish").length, 1);
  // Nothing more to do.
  assert.deepEqual(await publisher.publishDue(), {
    published: 0,
    retrying: 0,
    failed: 0,
    uncertain: 0,
  });
});

test("a Reel goes to Threads as its rendered video", async () => {
  const store = postStore(
    publishedPost({
      format: "reel",
      reel: {
        render: { video: { url: "https://res.cloudinary.com/v/reel.mp4" } },
      },
    }),
  );
  const graph = publishGraph();
  await createThreadsPublisher({
    store,
    graph,
    auth: readyAuth,
    clock: () => NOW,
    sleep: async () => {},
    log: capture().log,
  }).publishDue();
  const create = graph.calls.find(([name]) => name === "create")[1];
  assert.equal(create.mediaType, "VIDEO");
  assert.equal(create.videoUrl, "https://res.cloudinary.com/v/reel.mp4");
  assert.equal(store.post.threads.state, "published");
});

test("never twice: a published container without a saved id is matched, or becomes uncertain; a saved id is only verified", async () => {
  // Saved media id: verify only.
  let store = postStore(
    publishedPost({
      threads: { state: "pending", nextAttemptAt: NOW, mediaId: "th-9" },
    }),
  );
  let graph = publishGraph();
  await createThreadsPublisher({
    store,
    graph,
    auth: readyAuth,
    clock: () => NOW,
    sleep: async () => {},
    log: capture().log,
  }).publishDue();
  assert.equal(store.post.threads.state, "published");
  assert.equal(graph.calls.length, 0);

  // Container published, two candidates: uncertain, nothing posted again.
  const crashed = {
    state: "pending",
    nextAttemptAt: NOW,
    containerId: "c-old",
    containerCreatedAt: NOW,
    mediaType: "IMAGE",
  };
  store = postStore(publishedPost({ threads: { ...crashed } }));
  graph = publishGraph({
    async getContainer() {
      return { status: "PUBLISHED" };
    },
    async recentPosts() {
      return [
        { id: "a", timestamp: NOW.toISOString(), media_type: "IMAGE" },
        { id: "b", timestamp: NOW.toISOString(), media_type: "IMAGE" },
      ];
    },
  });
  const summary = await createThreadsPublisher({
    store,
    graph,
    auth: readyAuth,
    clock: () => NOW,
    sleep: async () => {},
    log: capture().log,
  }).publishDue();
  assert.equal(summary.uncertain, 1);
  assert.equal(store.post.threads.state, "uncertain");
  assert.equal(
    graph.calls.filter(([n]) => n === "create" || n === "publish").length,
    0,
  );

  // Exactly one match: recorded as published.
  store = postStore(publishedPost({ threads: { ...crashed } }));
  graph = publishGraph({
    async getContainer() {
      return { status: "PUBLISHED" };
    },
    async recentPosts() {
      return [
        { id: "only", timestamp: NOW.toISOString(), media_type: "IMAGE" },
      ];
    },
  });
  await createThreadsPublisher({
    store,
    graph,
    auth: readyAuth,
    clock: () => NOW,
    sleep: async () => {},
    log: capture().log,
  }).publishDue();
  assert.equal(store.post.threads.mediaId, "only");
  assert.equal(store.post.threads.state, "published");
});

test("not connected fails (Instagram untouched); a timeout is retried later; retry and skip are a person's choice", async () => {
  const store = postStore(
    publishedPost({
      publishing: { instagram: { status: "published", externalId: "ig-1" } },
    }),
  );
  const notes = [];
  const done = [];
  const publisher = createThreadsPublisher({
    store,
    graph: publishGraph(),
    auth: {
      publishReadiness: async () => ({
        ok: false,
        code: "THREADS_NOT_CONNECTED",
        message: "No Threads token is stored",
      }),
    },
    clock: () => NOW,
    sleep: async () => {},
    notify: async (n) => notes.push(n.type),
    onDone: async (id) => done.push(id),
    log: capture().log,
  });
  await publisher.publishDue();
  assert.equal(store.post.threads.state, "failed");
  assert.equal(store.post.threads.lastError.code, "THREADS_NOT_CONNECTED");
  assert.deepEqual(store.post.publishing.instagram, {
    status: "published",
    externalId: "ig-1",
  });
  assert.deepEqual(notes, ["threads_failed"]);

  await publisher.retry(store.post._id);
  assert.equal(store.post.threads.state, "pending");
  await publisher.skip(store.post._id);
  assert.equal(store.post.threads.state, "skipped");
  assert.equal(store.post.threads.skippedReason, "skipped_by_staff");
  assert.deepEqual(done, [store.post._id]);
  await assert.rejects(() => publisher.skip(store.post._id), {
    code: "THREADS_NOT_SKIPPABLE",
  });

  const timeoutStore = postStore(publishedPost());
  const flaky = createThreadsPublisher({
    store: timeoutStore,
    graph: publishGraph({
      async createContainer() {
        throw Object.assign(new Error("slow"), { code: "META_TIMEOUT" });
      },
    }),
    auth: readyAuth,
    clock: () => NOW,
    sleep: async () => {},
    log: capture().log,
  });
  assert.equal((await flaky.publishDue()).retrying, 1);
  assert.equal(timeoutStore.post.threads.state, "pending");
  assert.ok(timeoutStore.post.threads.nextAttemptAt > NOW);
});

test("queue: only once per post; off means skipped with the reason", async () => {
  const store = postStore(publishedPost({ threads: undefined }));
  const publisher = createThreadsPublisher({
    store,
    graph: publishGraph(),
    auth: readyAuth,
    clock: () => NOW,
    log: capture().log,
  });
  await publisher.queue(store.post._id, {
    enabled: false,
    reason: "cross_post_off",
  });
  assert.equal(store.post.threads.state, "skipped");
  await publisher.queue(store.post._id, { enabled: true });
  assert.equal(
    store.post.threads.state,
    "skipped",
    "never re-queued automatically",
  );
});

// --- settings, views, cleanup ----------------------------------------

test("cross-posting follows the post's tick, else the setting (off by default)", () => {
  assert.equal(threadsWanted({}, {}), false);
  assert.equal(
    threadsWanted({}, { social: { threads: { crossPost: true } } }),
    true,
  );
  assert.equal(
    threadsWanted(
      { threadsOnPublish: false },
      { social: { threads: { crossPost: true } } },
    ),
    false,
  );
  assert.equal(threadsWanted({ threadsOnPublish: true }, {}), true);
  assert.equal(threadsView({}), null);
  assert.equal(
    threadsView({ threads: { state: "published", mediaId: "x" } }).mediaId,
    "x",
  );
});

test("cleanup keeps media until Threads is published or skipped; older posts are unaffected", () => {
  const base = { status: "published", format: "image" };
  assert.equal(destinationsDone(base), true, "older posts without Threads");
  for (const state of ["pending", "publishing", "failed", "uncertain"])
    assert.equal(
      destinationsDone({ ...base, threads: { state } }),
      false,
      state,
    );
  assert.equal(
    destinationsDone({ ...base, threads: { state: "published" } }),
    true,
  );
  assert.equal(
    destinationsDone({ ...base, threads: { state: "skipped" } }),
    true,
  );
  assert.equal(
    destinationsDone({
      status: "published",
      format: "reel",
      story: { state: "verified" },
      threads: { state: "pending" },
    }),
    false,
  );
});
