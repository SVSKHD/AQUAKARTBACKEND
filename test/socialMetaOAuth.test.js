import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import {
  createMetaOAuthCallbackRouter,
  createMetaOAuthRouter,
} from "../src/routes/socialMetaOAuth.js";
import { createMetaWebhookRouter } from "../src/routes/socialMetaWebhook.js";
import {
  createMetaOAuth,
  STATE_TTL_MS,
  tokenFingerprint,
} from "../src/social/meta/oauth.js";
import { readMetaWebhookConfig } from "../src/social/meta/config.js";

// Meta OAuth (Connect Instagram): authorize, callback checks (state, denial,
// exchange, token, account), storage only after validation, status/test,
// log hygiene, and the webhook still answering. A real HTTP server on a
// random port; Meta, MongoDB and aqua-env are in-memory fakes.

const APP_ID = "1103576422713910";
const SECRET = "test-app-secret-0123456789abcdef";
const IG_ID = "17841448664063890";
const NEW_TOKEN = `EAAnew${"x".repeat(60)}`;
const OLD_TOKEN = `EAAold${"y".repeat(60)}`;
const CODE = `code-${"c".repeat(40)}`;

const env = (overrides = {}) => ({
  META_APP_ID: APP_ID,
  META_CONFIG_ID: "2644057449410965",
  META_APP_SECRET: SECRET,
  META_WEBHOOK_VERIFY_TOKEN: "v".repeat(64),
  META_REDIRECT_URI: "https://api.aquakart.co.in/v1/social/meta/callback",
  INSTAGRAM_USER_ID: IG_ID,
  INSTAGRAM_USERNAME: "aquakart.co.in",
  INSTAGRAM_ACCESS_TOKEN: OLD_TOKEN,
  ...overrides,
});

const matches = (row, filter) =>
  Object.entries(filter).every(([key, want]) => {
    if (want && typeof want === "object" && "$gt" in want)
      return row[key] > want.$gt;
    if (want === null) return row[key] == null;
    return String(row[key]) === String(want);
  });

const stateModel = () => {
  const rows = [];
  return {
    rows,
    async create(doc) {
      rows.push({ usedAt: null, ...doc });
    },
    async findOneAndUpdate(filter, update) {
      const row = rows.find((r) => matches(r, filter));
      if (!row) return null;
      Object.assign(row, update.$set);
      return { ...row };
    },
    async findOne(filter) {
      const row = rows.find((r) => matches(r, filter));
      return row ? { ...row } : null;
    },
  };
};

const connectionModel = () => {
  const rows = [];
  return {
    rows,
    async updateOne(filter, update, options = {}) {
      let row = rows.find((r) => matches(r, filter));
      if (!row && options.upsert) {
        row = { ...filter, ...(update.$setOnInsert || {}) };
        rows.push(row);
      }
      if (row) Object.assign(row, update.$set);
    },
    async findOne(filter) {
      const row = rows.find((r) => matches(r, filter));
      return row ? { ...row } : null;
    },
  };
};

// Fake Meta Graph API. Override pieces per test.
const metaFake = (overrides = {}) => {
  const calls = [];
  const behaviour = {
    exchange: () => ({
      status: 200,
      body: { access_token: NEW_TOKEN, token_type: "bearer" },
    }),
    debug: () => ({
      status: 200,
      body: {
        data: {
          app_id: APP_ID,
          type: "SYSTEM_USER",
          is_valid: true,
          expires_at: 0,
          data_access_expires_at: 0,
          scopes: [
            "instagram_basic",
            "instagram_content_publish",
            "pages_show_list",
          ],
        },
      },
    }),
    account: () => ({
      status: 200,
      body: { id: IG_ID, username: "aquakart.co.in" },
    }),
    ...overrides,
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v[0-9.]+\//, "");
    calls.push({ path, query: Object.fromEntries(u.searchParams), init });
    const pick =
      path === "oauth/access_token"
        ? behaviour.exchange
        : path === "debug_token"
          ? behaviour.debug
          : path === IG_ID
            ? behaviour.account
            : () => ({ status: 404, body: { error: { message: "nope" } } });
    const { status, body } = pick(u, init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
};

const setup = async ({
  meta = metaFake(),
  envOverrides = {},
  allow = true,
  now = () => new Date(),
  startupFingerprint,
} = {}) => {
  const vars = env(envOverrides);
  const State = stateModel();
  const Connection = connectionModel();
  const stored = [];
  const envStore = {
    async set(name, input, actor) {
      stored.push({ name, ...input, actor });
      vars[name] = input.value;
    },
  };
  const logs = [];
  const log = {
    info: (text) => logs.push(text),
    warn: (text) => logs.push(text),
    error: (text) => logs.push(text),
  };
  const service = createMetaOAuth({
    getConfig: () => readMetaWebhookConfig(vars),
    getInstagramConfig: () => ({
      userId: vars.INSTAGRAM_USER_ID,
      accessToken: vars.INSTAGRAM_ACCESS_TOKEN,
      apiVersion: "v26.0",
      graphBaseUrl:
        vars.INSTAGRAM_GRAPH_BASE_URL || "https://graph.facebook.com",
    }),
    State,
    Connection,
    envStore,
    fetchImpl: meta.fetchImpl,
    now,
    log,
    startupFingerprint:
      startupFingerprint ?? tokenFingerprint(vars.INSTAGRAM_ACCESS_TOKEN),
  });
  const guard = () => [
    (req, res, next) => {
      if (!allow)
        return res.status(403).json({ message: "Insufficient permission" });
      req.user = { _id: "64b000000000000000000001" };
      return next();
    },
  ];
  const app = express();
  app.use(express.json());
  app.use(
    "/v1/social/meta/webhook",
    createMetaWebhookRouter({
      getConfig: () => readMetaWebhookConfig(vars),
      processor: { receive: async () => ({ stored: 0, duplicates: 0 }) },
      log,
    }),
  );
  app.use(
    "/v1/social/meta",
    createMetaOAuthCallbackRouter({ getService: async () => service }),
  );
  app.use(
    "/v1/social/meta",
    createMetaOAuthRouter({ getService: async () => service, guard }),
  );
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    vars,
    State,
    Connection,
    stored,
    logs,
    meta,
    service,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

const getAuthorizeUrl = async (ctx, query = "") => {
  const response = await fetch(
    `${ctx.base}/v1/social/meta/authorize?format=json${query}`,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  return new URL(body.authorizeUrl);
};

const callback = async (ctx, params) => {
  const response = await fetch(
    `${ctx.base}/v1/social/meta/callback?${new URLSearchParams(params)}`,
    { redirect: "manual" },
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  return new URL(response.headers.get("location"));
};

const assertNoSecrets = (ctx, extra = []) => {
  const text = ctx.logs.join("\n");
  for (const secret of [NEW_TOKEN, SECRET, CODE, ...extra])
    assert.ok(!text.includes(secret), "a secret reached the logs");
};

test("authorize builds the Login for Business URL and stores only a hash", async () => {
  const ctx = await setup();
  try {
    const url = await getAuthorizeUrl(ctx, "&returnTo=http://localhost:5173");
    assert.equal(url.origin, "https://www.facebook.com");
    assert.equal(url.pathname, "/v26.0/dialog/oauth");
    assert.equal(url.searchParams.get("client_id"), APP_ID);
    assert.equal(url.searchParams.get("config_id"), "2644057449410965");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      "https://api.aquakart.co.in/v1/social/meta/callback",
    );
    const state = url.searchParams.get("state");
    assert.ok(state.length >= 40);
    const [row] = ctx.State.rows;
    assert.equal(
      row.stateHash,
      crypto.createHash("sha256").update(state).digest("hex"),
    );
    assert.ok(!JSON.stringify(ctx.State.rows).includes(state));
    assert.equal(row.returnOrigin, "http://localhost:5173");

    // Without JSON it redirects straight to Meta.
    const direct = await fetch(`${ctx.base}/v1/social/meta/authorize`, {
      redirect: "manual",
      headers: { accept: "text/html" },
    });
    assert.equal(direct.status, 302);
    assert.match(direct.headers.get("location"), /facebook\.com\/v26\.0/);
  } finally {
    await ctx.close();
  }
});

test("authorize refuses without permission, settings or a safe return origin", async () => {
  const denied = await setup({ allow: false });
  try {
    const r = await fetch(
      `${denied.base}/v1/social/meta/authorize?format=json`,
    );
    assert.equal(r.status, 403);
    assert.equal(denied.State.rows.length, 0);
  } finally {
    await denied.close();
  }
  const noSecret = await setup({ envOverrides: { META_APP_SECRET: "" } });
  try {
    const r = await fetch(
      `${noSecret.base}/v1/social/meta/authorize?format=json`,
    );
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.equal(body.code, "META_NOT_CONFIGURED");
    assert.deepEqual(body.details.missing, ["META_APP_SECRET"]);
  } finally {
    await noSecret.close();
  }
  const igLogin = await setup({
    envOverrides: { INSTAGRAM_GRAPH_BASE_URL: "https://graph.instagram.com" },
  });
  try {
    const r = await fetch(
      `${igLogin.base}/v1/social/meta/authorize?format=json`,
    );
    assert.equal(r.status, 503);
  } finally {
    await igLogin.close();
  }
  const evil = await setup();
  try {
    await getAuthorizeUrl(evil, "&returnTo=https://evil.example.com");
    assert.equal(
      evil.State.rows[0].returnOrigin,
      "https://admin.aquakart.co.in",
    );
  } finally {
    await evil.close();
  }
});

test("successful callback validates, then stores the token encrypted and reports connected", async () => {
  const ctx = await setup();
  try {
    const state = (await getAuthorizeUrl(ctx)).searchParams.get("state");
    const location = await callback(ctx, { code: CODE, state });
    assert.equal(location.origin, "https://admin.aquakart.co.in");
    assert.equal(location.pathname, "/dashboard");
    assert.equal(location.searchParams.get("tab"), "social-posts");
    assert.equal(location.searchParams.get("meta"), "connected");
    assert.ok(!location.href.includes(NEW_TOKEN));
    assert.ok(!location.href.includes(CODE));

    const exchange = ctx.meta.calls.find(
      (c) => c.path === "oauth/access_token",
    );
    assert.equal(exchange.query.code, CODE);
    assert.equal(exchange.query.client_id, APP_ID);
    assert.equal(
      exchange.query.redirect_uri,
      "https://api.aquakart.co.in/v1/social/meta/callback",
    );
    const account = ctx.meta.calls.find((c) => c.path === IG_ID);
    assert.equal(account.init.headers.authorization, `Bearer ${NEW_TOKEN}`);

    assert.deepEqual(
      ctx.stored.map(({ name, secret }) => ({ name, secret })),
      [{ name: "INSTAGRAM_ACCESS_TOKEN", secret: true }],
    );
    assert.equal(ctx.stored[0].value, NEW_TOKEN);
    const [row] = ctx.Connection.rows;
    assert.equal(row.accountId, IG_ID);
    assert.equal(row.username, "aquakart.co.in");
    assert.equal(row.tokenType, "SYSTEM_USER");
    assert.equal(row.expiresAt, null); // expires_at 0 = never
    assert.equal(row.lastCheckOk, true);
    assert.equal(row.tokenFingerprint, tokenFingerprint(NEW_TOKEN));
    assert.ok(!JSON.stringify(ctx.Connection.rows).includes(NEW_TOKEN));

    // Publishing loaded the old token at startup: a restart is needed.
    const status = await (
      await fetch(`${ctx.base}/v1/social/meta/status`)
    ).json();
    assert.equal(status.status.restartRequired, true);
    assert.equal(status.status.connection.neverExpires, true);
    assert.ok(!JSON.stringify(status).includes(NEW_TOKEN));
    assert.ok(!JSON.stringify(status).includes(SECRET));
    assertNoSecrets(ctx, [state]);
  } finally {
    await ctx.close();
  }
});

test("replayed, expired and unknown states are refused before any Meta call", async () => {
  let clock = Date.now();
  const ctx = await setup({ now: () => new Date(clock) });
  try {
    const state = (await getAuthorizeUrl(ctx)).searchParams.get("state");
    assert.equal(
      (await callback(ctx, { code: CODE, state })).searchParams.get("meta"),
      "connected",
    );
    const replay = await callback(ctx, { code: CODE, state });
    assert.equal(replay.searchParams.get("reason"), "replayed_state");
    assert.equal(ctx.stored.length, 1);

    const late = (await getAuthorizeUrl(ctx)).searchParams.get("state");
    clock += STATE_TTL_MS + 1000;
    const before = ctx.meta.calls.length;
    const expired = await callback(ctx, { code: CODE, state: late });
    assert.equal(expired.searchParams.get("reason"), "expired_state");

    const unknown = await callback(ctx, {
      code: CODE,
      state: "z".repeat(43),
    });
    assert.equal(unknown.searchParams.get("reason"), "invalid_state");
    const missing = await callback(ctx, { code: CODE });
    assert.equal(missing.searchParams.get("reason"), "invalid_state");
    assert.equal(ctx.meta.calls.length, before);
    assert.equal(ctx.stored.length, 1);
  } finally {
    await ctx.close();
  }
});

test("denial and exchange failures keep the working token", async () => {
  const ctx = await setup();
  try {
    let state = (await getAuthorizeUrl(ctx)).searchParams.get("state");
    const denied = await callback(ctx, {
      state,
      error: "access_denied",
      error_reason: "user_denied",
      error_description: "Permissions error",
    });
    assert.equal(denied.searchParams.get("reason"), "denied");
    assert.equal(ctx.meta.calls.length, 0);
    assert.equal(
      ctx.Connection.rows[0].lastAttemptError,
      "denied: user_denied",
    );
  } finally {
    await ctx.close();
  }

  for (const [error, reason] of [
    [
      { code: 100, error_subcode: 36007, message: "code has expired" },
      "code_expired",
    ],
    [{ code: 1, message: "An unknown error" }, "exchange_failed"],
  ]) {
    const meta = metaFake({
      exchange: () => ({ status: 400, body: { error } }),
    });
    const failing = await setup({ meta });
    try {
      const state = (await getAuthorizeUrl(failing)).searchParams.get("state");
      const location = await callback(failing, { code: CODE, state });
      assert.equal(location.searchParams.get("reason"), reason);
      assert.equal(failing.stored.length, 0);
      assert.equal(failing.vars.INSTAGRAM_ACCESS_TOKEN, OLD_TOKEN);
      assertNoSecrets(failing, [state]);
    } finally {
      await failing.close();
    }
  }
});

test("a token for another account, app, or without permissions is never stored", async () => {
  const cases = [
    [
      {
        account: () => ({
          status: 200,
          body: { id: "999", username: "other" },
        }),
      },
      "wrong_account",
    ],
    [
      {
        account: () => ({
          status: 200,
          body: { id: IG_ID, username: "someone.else" },
        }),
      },
      "wrong_account",
    ],
    [
      {
        account: () => ({
          status: 400,
          body: { error: { code: 100, message: "Unsupported get request" } },
        }),
      },
      "wrong_account",
    ],
    [
      {
        debug: () => ({
          status: 200,
          body: {
            data: {
              app_id: APP_ID,
              is_valid: true,
              expires_at: 0,
              scopes: ["instagram_basic"],
            },
          },
        }),
      },
      "missing_permissions",
    ],
    [
      {
        debug: () => ({
          status: 200,
          body: {
            data: {
              app_id: "42",
              is_valid: true,
              scopes: ["instagram_basic", "instagram_content_publish"],
            },
          },
        }),
      },
      "token_wrong_app",
    ],
    [
      {
        debug: () => ({
          status: 200,
          body: {
            data: {
              app_id: APP_ID,
              is_valid: true,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              scopes: ["instagram_basic", "instagram_content_publish"],
            },
          },
        }),
      },
      "token_expiring",
    ],
    [
      { debug: () => ({ status: 200, body: { data: { is_valid: false } } }) },
      "token_invalid",
    ],
  ];
  for (const [overrides, reason] of cases) {
    const ctx = await setup({ meta: metaFake(overrides) });
    try {
      const state = (await getAuthorizeUrl(ctx)).searchParams.get("state");
      const location = await callback(ctx, { code: CODE, state });
      assert.equal(location.searchParams.get("meta"), "error");
      assert.equal(location.searchParams.get("reason"), reason);
      assert.equal(ctx.stored.length, 0, reason);
      assert.equal(ctx.vars.INSTAGRAM_ACCESS_TOKEN, OLD_TOKEN);
      assertNoSecrets(ctx, [state]);
    } finally {
      await ctx.close();
    }
  }
});

test("a 60-day token is accepted and its real expiry recorded", async () => {
  const expires = Math.floor(Date.now() / 1000) + 60 * 24 * 3600;
  const ctx = await setup({
    meta: metaFake({
      debug: () => ({
        status: 200,
        body: {
          data: {
            app_id: APP_ID,
            type: "USER",
            is_valid: true,
            expires_at: expires,
            scopes: ["instagram_basic", "instagram_content_publish"],
          },
        },
      }),
    }),
  });
  try {
    const state = (await getAuthorizeUrl(ctx)).searchParams.get("state");
    const location = await callback(ctx, { code: CODE, state });
    assert.equal(location.searchParams.get("meta"), "connected");
    assert.equal(ctx.Connection.rows[0].expiresAt.getTime(), expires * 1000);
    assert.equal(ctx.Connection.rows[0].tokenType, "USER");
  } finally {
    await ctx.close();
  }
});

test("Test connection checks the stored token and records the result", async () => {
  const ok = await setup();
  try {
    const r = await fetch(`${ok.base}/v1/social/meta/test`, { method: "POST" });
    assert.equal(r.status, 200);
    const { status } = await r.json();
    assert.equal(status.connection.lastCheckOk, true);
    assert.equal(status.connection.accountId, IG_ID);
    assert.equal(status.restartRequired, false);
    assert.ok(status.connection.lastSuccessAt);
    const debug = ok.meta.calls.find((c) => c.path === "debug_token");
    assert.equal(debug.query.input_token, OLD_TOKEN);
  } finally {
    await ok.close();
  }
  const bad = await setup({
    meta: metaFake({
      debug: () => ({ status: 200, body: { data: { is_valid: false } } }),
    }),
  });
  try {
    const { status } = await (
      await fetch(`${bad.base}/v1/social/meta/test`, { method: "POST" })
    ).json();
    assert.equal(status.connection.lastCheckOk, false);
    assert.match(status.connection.lastError, /token_invalid/);
    assert.equal(status.connection.lastSuccessAt, null);
  } finally {
    await bad.close();
  }
  // Meta refuses to inspect the token (e.g. an Instagram-Login token): its
  // reason is shown, never the token.
  const unreadable = await setup({
    meta: metaFake({
      debug: () => ({
        status: 400,
        body: {
          error: {
            code: 190,
            message: "Invalid OAuth access token - Cannot parse access token",
          },
        },
      }),
    }),
  });
  try {
    const { status } = await (
      await fetch(`${unreadable.base}/v1/social/meta/test`, { method: "POST" })
    ).json();
    assert.equal(status.connection.lastCheckOk, false);
    assert.match(status.connection.lastError, /Cannot parse access token/);
    assert.match(status.connection.lastError, /code 190/);
    assert.ok(!status.connection.lastError.includes(OLD_TOKEN));
  } finally {
    await unreadable.close();
  }
  const none = await setup({ envOverrides: { INSTAGRAM_ACCESS_TOKEN: "" } });
  try {
    const r = await fetch(`${none.base}/v1/social/meta/test`, {
      method: "POST",
    });
    assert.equal(r.status, 409);
  } finally {
    await none.close();
  }
});

test("the webhook keeps answering next to the OAuth routes", async () => {
  const ctx = await setup();
  try {
    const verify = await fetch(
      `${ctx.base}/v1/social/meta/webhook?hub.mode=subscribe&hub.verify_token=${"v".repeat(64)}&hub.challenge=abc`,
    );
    assert.equal(verify.status, 200);
    assert.equal(await verify.text(), "abc");
    const unsigned = await fetch(`${ctx.base}/v1/social/meta/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unsigned.status, 401);
  } finally {
    await ctx.close();
  }
});
