import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import express from "express";
import { createMetaWebhookRouter } from "../src/routes/socialMetaWebhook.js";
import { createMetaWebhookProcessor } from "../src/social/meta/processor.js";
import { normalizeMetaEvents } from "../src/social/meta/events.js";
import { checkSignature, signBody } from "../src/social/meta/signature.js";
import { readMetaWebhookConfig } from "../src/social/meta/config.js";

// Meta Instagram webhook: verification, signatures, duplicate deliveries,
// async processing and log hygiene. Runs a real HTTP server on a random
// port; nothing reaches Meta or MongoDB.

const SECRET = "test-app-secret-0123456789abcdef";
const VERIFY = "a".repeat(64);

const config = (overrides = {}) =>
  readMetaWebhookConfig({
    META_APP_SECRET: SECRET,
    META_WEBHOOK_VERIFY_TOKEN: VERIFY,
    INSTAGRAM_USER_ID: "17841448664063890",
    ...overrides,
  });

// In-memory stand-in for the MetaWebhookEvent model (unique eventKey).
const eventModel = () => {
  const rows = [];
  let id = 0;
  const match = (row, filter) =>
    Object.entries(filter).every(([key, want]) =>
      want && typeof want === "object" && "$in" in want
        ? want.$in.includes(row[key])
        : String(row[key]) === String(want),
    );
  const apply = (row, update) => {
    Object.assign(row, update.$set || {});
    for (const [key, by] of Object.entries(update.$inc || {}))
      row[key] = (row[key] || 0) + by;
  };
  return {
    rows,
    async create(doc) {
      if (rows.some((r) => r.eventKey === doc.eventKey)) {
        const error = new Error("E11000 duplicate key");
        error.code = 11000;
        throw error;
      }
      const row = { _id: `e${(id += 1)}`, attempts: 0, ...doc };
      rows.push(row);
      return { toObject: () => ({ ...row }) };
    },
    async updateOne(filter, update) {
      const row = rows.find((r) => match(r, filter));
      if (row) apply(row, update);
      return { modifiedCount: row ? 1 : 0 };
    },
    findOneAndUpdate(filter, update) {
      const row = rows.find((r) => match(r, filter));
      if (row) apply(row, update);
      return { lean: async () => (row ? { ...row } : null) };
    },
  };
};

const captureLog = () => {
  const lines = [];
  const push = (...args) => lines.push(args.join(" "));
  return { lines, log: { log: push, warn: push, error: push } };
};

// Same raw-body capture as app.js.
const serve = async ({ getConfig = () => config(), handlers = {} } = {}) => {
  const Event = eventModel();
  const { lines, log } = captureLog();
  const pending = [];
  const processor = createMetaWebhookProcessor({
    Event,
    handlers,
    getConfig,
    log,
    defer: (fn) => pending.push(fn),
  });
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buffer) => {
        if (req.originalUrl?.startsWith("/v1/social/meta/webhook"))
          req.rawBody = Buffer.from(buffer);
      },
    }),
  );
  app.use(
    "/v1/social/meta/webhook",
    createMetaWebhookRouter({ getConfig, processor, log }),
  );
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v1/social/meta/webhook`;
  return {
    Event,
    lines,
    base,
    settle: () => Promise.all(pending.splice(0).map((fn) => fn())),
    close: () => new Promise((resolve) => server.close(resolve)),
    post: (body, { secret = SECRET, header } = {}) => {
      const raw = Buffer.from(JSON.stringify(body));
      return fetch(base, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(header === null
            ? {}
            : { "x-hub-signature-256": header || signBody(raw, secret) }),
        },
        body: raw,
      });
    },
  };
};

const COMMENT_BODY = {
  object: "instagram",
  entry: [
    {
      id: "17841448664063890",
      time: 1796600000,
      changes: [
        {
          field: "comments",
          value: {
            id: "18000000000000001",
            text: "secret customer comment",
            from: { id: "555", username: "someone" },
            media: { id: "17900000000000001" },
          },
        },
      ],
    },
  ],
};

const MESSAGE_BODY = {
  object: "instagram",
  entry: [
    {
      id: "17841448664063890",
      time: 1796600000000,
      messaging: [
        {
          sender: { id: "777" },
          recipient: { id: "17841448664063890" },
          timestamp: 1796600000000,
          message: { mid: "aWdfZAG1faXRlbToxOk1lc3NhZA", text: "private DM" },
        },
      ],
    },
  ],
};

test("verification echoes hub.challenge exactly when the token matches", async () => {
  const s = await serve();
  try {
    const ok = await fetch(
      `${s.base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1158201444`,
    );
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "1158201444");

    for (const query of [
      `hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`,
      `hub.mode=unsubscribe&hub.verify_token=${VERIFY}&hub.challenge=1`,
      `hub.mode=subscribe&hub.challenge=1`,
      `hub.mode=subscribe&hub.verify_token=${VERIFY}`,
    ]) {
      const res = await fetch(`${s.base}?${query}`);
      assert.equal(res.status, 403, query);
    }
    // The token never reaches the logs.
    assert.ok(s.lines.every((l) => !l.includes(VERIFY)));
  } finally {
    await s.close();
  }
});

test("verification is refused while no verify token is configured", async () => {
  const s = await serve({
    getConfig: () => config({ META_WEBHOOK_VERIFY_TOKEN: "" }),
  });
  try {
    const res = await fetch(
      `${s.base}?hub.mode=subscribe&hub.verify_token=&hub.challenge=1`,
    );
    assert.equal(res.status, 403);
    assert.match(s.lines.join("\n"), /token_not_configured/);
  } finally {
    await s.close();
  }
});

test("a correctly signed delivery is stored, answered and processed after the reply", async () => {
  const seen = [];
  const s = await serve({
    handlers: { "instagram:comment": async (event) => seen.push(event) },
  });
  try {
    const res = await s.post(COMMENT_BODY);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "EVENT_RECEIVED");
    // Stored before the answer; processed only afterwards.
    assert.equal(s.Event.rows.length, 1);
    assert.equal(seen.length, 0);
    await s.settle();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].eventKey, "instagram:comments:18000000000000001");
    assert.equal(s.Event.rows[0].status, "processed");
    assert.equal(s.Event.rows[0].handler, "instagram:comment");
  } finally {
    await s.close();
  }
});

test("bad, missing and wrong-secret signatures are rejected and nothing is stored", async () => {
  const s = await serve();
  try {
    assert.equal((await s.post(COMMENT_BODY, { secret: "other" })).status, 401);
    assert.equal((await s.post(COMMENT_BODY, { header: null })).status, 401);
    assert.equal(
      (await s.post(COMMENT_BODY, { header: "sha256=zz" })).status,
      401,
    );
    assert.equal(
      (await s.post(COMMENT_BODY, { header: `sha1=${"0".repeat(40)}` })).status,
      401,
    );
    // A valid signature for different bytes (body tampered in transit).
    const tampered = signBody(Buffer.from("{}"), SECRET);
    assert.equal(
      (await s.post(COMMENT_BODY, { header: tampered })).status,
      401,
    );
    assert.equal(s.Event.rows.length, 0);
  } finally {
    await s.close();
  }
});

test("deliveries are refused (503) while the app secret is not configured", async () => {
  const s = await serve({ getConfig: () => config({ META_APP_SECRET: "" }) });
  try {
    assert.equal((await s.post(COMMENT_BODY)).status, 503);
    assert.equal(s.Event.rows.length, 0);
  } finally {
    await s.close();
  }
});

test("a redelivered event is acknowledged but stored and processed once", async () => {
  const seen = [];
  const s = await serve({
    handlers: { "instagram:message": async (event) => seen.push(event) },
  });
  try {
    assert.equal((await s.post(MESSAGE_BODY)).status, 200);
    assert.equal((await s.post(MESSAGE_BODY)).status, 200);
    await s.settle();
    assert.equal(s.Event.rows.length, 1);
    assert.equal(seen.length, 1);
    assert.match(s.lines.join("\n"), /"duplicates":1/);
  } finally {
    await s.close();
  }
});

test("logs never contain message text, usernames, the secret or the payload", async () => {
  const s = await serve({
    handlers: { "instagram:comment": async () => {} },
  });
  try {
    await s.post(COMMENT_BODY);
    await s.post(MESSAGE_BODY);
    await s.settle();
    const all = s.lines.join("\n");
    for (const secret of [
      "secret customer comment",
      "private DM",
      "someone",
      SECRET,
    ])
      assert.ok(!all.includes(secret), secret);
  } finally {
    await s.close();
  }
});

test("events are ignored when Instagram is switched off or has no handler", async () => {
  const off = await serve({
    getConfig: () => config({ INSTAGRAM_ENABLED: "false" }),
    handlers: { "instagram:comment": async () => assert.fail("must not run") },
  });
  try {
    assert.equal((await off.post(COMMENT_BODY)).status, 200);
    await off.settle();
    assert.equal(off.Event.rows[0].status, "ignored");
    assert.equal(off.Event.rows[0].lastError, "platform_disabled");
  } finally {
    await off.close();
  }
  const none = await serve();
  try {
    await none.post(MESSAGE_BODY);
    await none.settle();
    assert.equal(none.Event.rows[0].status, "ignored");
  } finally {
    await none.close();
  }
});

test("a failing handler marks the event failed without exposing the error text", async () => {
  const s = await serve({
    handlers: {
      "instagram:comment": async () => {
        const error = new Error("private DM content in the error");
        error.code = "BOOM";
        throw error;
      },
    },
  });
  try {
    assert.equal((await s.post(COMMENT_BODY)).status, 200);
    await s.settle();
    assert.equal(s.Event.rows[0].status, "failed");
    assert.equal(s.Event.rows[0].lastError, "BOOM");
    assert.ok(!s.lines.join("\n").includes("private DM content"));
  } finally {
    await s.close();
  }
});

test("events normalise with stable keys for comments, mentions, messages and Facebook", () => {
  const events = normalizeMetaEvents({
    object: "instagram",
    entry: [
      {
        id: "17841448664063890",
        time: 1796600000,
        changes: [
          { field: "comments", value: { id: "c1" } },
          { field: "mentions", value: { media_id: "m1", comment_id: "c9" } },
          { field: "story_insights", value: { media_id: "s1", reach: 3 } },
          { field: "comments", value: { id: "c1" } },
        ],
        messaging: [
          { sender: { id: "1" }, timestamp: 1, message: { mid: "mid1" } },
          {
            sender: { id: "1" },
            timestamp: 2,
            message: { mid: "mid2", is_echo: true },
          },
          {
            sender: { id: "1" },
            timestamp: 3,
            reaction: { mid: "mid1", action: "react" },
          },
          { sender: { id: "1" }, timestamp: 4, read: { mid: "mid1" } },
        ],
      },
    ],
  });
  assert.deepEqual(
    events.map((e) => [e.kind, e.eventKey.split(":").slice(0, 3).join(":")]),
    [
      ["comment", "instagram:comments:c1"],
      ["mention", "instagram:mentions:c9"],
      ["story_insights", "instagram:story_insights:h"],
      ["message", "instagram:message:mid1"],
      ["message_echo", "instagram:message_echo:mid2"],
      ["reaction", "instagram:reaction:mid1"],
      ["read", "instagram:read:mid1"],
    ],
  );
  const fb = normalizeMetaEvents({
    object: "page",
    entry: [{ id: "p1", messaging: [{ message: { mid: "x" } }] }],
  });
  assert.equal(fb[0].platform, "facebook");
  assert.equal(normalizeMetaEvents({ object: "instagram" }).length, 0);
  assert.equal(normalizeMetaEvents(null).length, 0);
});

test("signature check is constant-format and fails closed", () => {
  const raw = Buffer.from('{"a":1}');
  assert.equal(
    checkSignature({
      rawBody: raw,
      header: signBody(raw, SECRET),
      appSecret: SECRET,
    }),
    null,
  );
  assert.equal(
    checkSignature({
      rawBody: raw,
      header: signBody(raw, SECRET),
      appSecret: "",
    }),
    "missing_secret",
  );
  assert.equal(
    checkSignature({ rawBody: null, header: "sha256=00", appSecret: SECRET }),
    "missing_body",
  );
});

test("config reuses INSTAGRAM_USER_ID and defaults Instagram to enabled", () => {
  const c = readMetaWebhookConfig({ INSTAGRAM_USER_ID: "1784" });
  assert.equal(c.instagram.accountId, "1784");
  assert.equal(c.instagram.enabled, true);
  assert.equal(
    readMetaWebhookConfig({ INSTAGRAM_ACCOUNT_ID: "9", INSTAGRAM_USER_ID: "1" })
      .instagram.accountId,
    "9",
  );
  assert.equal(readMetaWebhookConfig({}).appSecret, "");
});

test("app.js keeps the raw body for the webhook and mounts it before the logger and auth routes", () => {
  const source = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(source, /startsWith\("\/v1\/social\/meta\/webhook"\)/);
  const mount = source.indexOf('app.use("/v1/social/meta/webhook"');
  assert.ok(mount > 0);
  assert.ok(mount < source.indexOf('app.use(morgan("tiny"))'));
  assert.ok(mount < source.indexOf('app.use("/v1", userRoutes)'));
});
