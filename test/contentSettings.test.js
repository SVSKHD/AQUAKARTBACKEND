import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  mergeSettings,
  validateSettings,
} from "../src/content/settings.js";
import { createContentAutomationController } from "../src/controllers/crm/contentAutomation.js";
import { makeSettings } from "./support/contentFakes.js";

const API_KEY = "sk-ant-api03-test-key-0123456789abcdefWXYZ";
const WEBHOOK = "https://discord.com/api/webhooks/123456789/abc_DEF-ghi";

test("defaults are valid and match the documented schedule", () => {
  const settings = validateSettings(structuredClone(DEFAULT_SETTINGS));
  assert.equal(settings.enabled, false);
  assert.equal(settings.timezone, "Asia/Kolkata");
  assert.deepEqual(
    settings.slots.map((s) => `${s.name}@${s.draftBy}`),
    ["morning@08:00", "afternoon@12:00", "evening@17:00"],
  );
  assert.equal(settings.images.logo.widthPercent, 16);
});

test("nothing stored: defaults, null secrets, model falls back to Haiku 5.5", async () => {
  const { settings } = makeSettings();
  const info = await settings.getContentSettingsInfo();
  assert.equal(info.stored, false);
  assert.deepEqual(info.settings, DEFAULT_SETTINGS);
  assert.equal(await settings.getSecret("anthropic_api_key"), null);
  assert.equal(
    await settings.getSecret("anthropic_model"),
    DEFAULT_ANTHROPIC_MODEL,
  );
  assert.equal(DEFAULT_ANTHROPIC_MODEL, "claude-haiku-5-5");
});

test("secrets are stored encrypted, shown masked, and read back in plain", async () => {
  const { settings, model, env } = makeSettings();
  await settings.setSecret("anthropic_api_key", `  ${API_KEY}  `);
  const doc = model.docs.find((d) => d.key === "CONTENT_ANTHROPIC_API_KEY");
  assert.ok(doc, "stored under its aqua-env key");
  assert.equal(doc.secret, true);
  assert.ok(!JSON.stringify(doc).includes(API_KEY), "ciphertext only");

  assert.equal(await settings.getSecret("anthropic_api_key"), API_KEY);
  const status = await settings.secretStatus();
  const entry = status.find((s) => s.name === "anthropic_api_key");
  assert.equal(entry.configured, true);
  assert.equal(entry.value, `••••${API_KEY.slice(-4)}`);
  assert.ok(!JSON.stringify(status).includes(API_KEY));

  // The settings service never needs process.env for the value.
  delete env.CONTENT_ANTHROPIC_API_KEY;
  settings.invalidate();
  assert.equal(await settings.getSecret("anthropic_api_key"), API_KEY);
});

test("the model id is a plain (non-secret) entry", async () => {
  const { settings, model } = makeSettings();
  await settings.setSecret("anthropic_model", "claude-haiku-5-5");
  assert.equal(
    model.docs.find((d) => d.key === "CONTENT_ANTHROPIC_MODEL").secret,
    false,
  );
  const entry = (await settings.secretStatus()).find(
    (s) => s.name === "anthropic_model",
  );
  assert.equal(entry.value, "claude-haiku-5-5");
});

test("secret values are validated per provider", async () => {
  const { settings } = makeSettings();
  const code = (expected) => (error) => error.code === expected;
  await assert.rejects(
    settings.setSecret("anthropic_api_key", "short"),
    code("INVALID_VALUE"),
  );
  await assert.rejects(
    settings.setSecret("anthropic_api_key", ""),
    code("INVALID_VALUE"),
  );
  await assert.rejects(
    settings.setSecret(
      "discord_webhook",
      "https://evil.example.com/api/webhooks/1/x",
    ),
    code("INVALID_VALUE"),
  );
  await assert.rejects(
    settings.setSecret("cloudflare_account_id", "nothex"),
    code("INVALID_VALUE"),
  );
  await assert.rejects(settings.setSecret("nope", "x"), code("UNKNOWN_SECRET"));
  await settings.setSecret("discord_webhook", WEBHOOK);
  assert.equal(await settings.getSecret("discord_webhook"), WEBHOOK);
});

test("the shared GEMINI_KEY is read here but managed in Environment", async () => {
  const { settings, storeRaw } = makeSettings();
  storeRaw("GEMINI_KEY", "AIzaSy-existing-gemini-key-1234");
  assert.equal(
    await settings.getSecret("gemini_api_key"),
    "AIzaSy-existing-gemini-key-1234",
  );
  await assert.rejects(
    settings.setSecret("gemini_api_key", "AIzaSy-new-value-000000000"),
    (e) => e.code === "SHARED_SECRET" && e.status === 409,
  );
  await assert.rejects(
    settings.removeSecret("gemini_api_key"),
    (e) => e.code === "SHARED_SECRET",
  );
  const entry = (await settings.secretStatus()).find(
    (s) => s.name === "gemini_api_key",
  );
  assert.equal(entry.shared, true);
  assert.equal(entry.envKey, "GEMINI_KEY");
});

test("partial updates merge objects, replace arrays, and validate the whole", async () => {
  const { settings, model } = makeSettings();
  const { settings: saved } = await settings.saveContentSettings({
    enabled: true,
    images: { mode: "illustration", providerOrder: ["gemini"] },
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.images.mode, "illustration");
  assert.deepEqual(saved.images.providerOrder, ["gemini"]);
  assert.equal(
    saved.images.logo.widthPercent,
    16,
    "untouched nested keys kept",
  );
  assert.equal(saved.slots.length, 3);

  const doc = model.docs.find((d) => d.key === SETTINGS_KEY);
  assert.equal(doc.secret, false);
  const info = await settings.getContentSettingsInfo();
  assert.equal(info.stored, true);
  assert.equal(info.settings.enabled, true);
});

test("invalid settings are rejected with field paths", async () => {
  const { settings } = makeSettings();
  const issues = async (patch) => {
    try {
      await settings.saveContentSettings(patch);
    } catch (error) {
      assert.equal(error.code, "SETTINGS_INVALID");
      return Object.keys(error.details);
    }
    assert.fail("expected SETTINGS_INVALID");
  };
  assert.deepEqual(
    await issues({
      slots: [{ name: "late", prepareAt: "18:00", draftBy: "08:00" }],
    }),
    ["slots.0.prepareAt"],
  );
  assert.ok(
    (
      await issues({
        slots: [
          { name: "a", prepareAt: "05:00", draftBy: "08:00" },
          { name: "a", prepareAt: "06:00", draftBy: "09:00" },
        ],
      })
    ).includes("slots.1.name"),
  );
  assert.deepEqual(await issues({ images: { logo: { widthPercent: 30 } } }), [
    "images.logo.widthPercent",
  ]);
  assert.deepEqual(
    await issues({ images: { logo: { whiteUrl: "http://x.test/a.png" } } }),
    ["images.logo.whiteUrl"],
  );
  assert.deepEqual(await issues({ timezone: "Mars/Olympus" }), ["timezone"]);
  assert.deepEqual(
    await issues({ links: { crmDraftUrl: "https://crm.test/blogs" } }),
    ["links.crmDraftUrl"],
  );
  assert.ok(
    (await issues({ surprise: true })).length === 1,
    "unknown keys rejected",
  );
  await assert.rejects(
    settings.saveContentSettings("nope"),
    (e) => e.code === "SETTINGS_INVALID",
  );
});

test("reads are cached for 60 s and invalidated by writes", async () => {
  const { settings, time, storeRaw, model } = makeSettings();
  storeRaw("CONTENT_DISCORD_WEBHOOK", WEBHOOK);
  assert.equal(await settings.getSecret("discord_webhook"), WEBHOOK);
  model.docs.splice(
    model.docs.findIndex((d) => d.key === "CONTENT_DISCORD_WEBHOOK"),
    1,
  );

  time.now += 59 * 1000;
  assert.equal(
    await settings.getSecret("discord_webhook"),
    WEBHOOK,
    "still cached",
  );
  time.now += 2 * 1000;
  assert.equal(
    await settings.getSecret("discord_webhook"),
    null,
    "cache expired",
  );

  const changes = [];
  settings.onChange((change) => changes.push(change));
  await settings.saveContentSettings({ bufferTarget: 3 });
  await settings.setSecret("discord_webhook", WEBHOOK);
  assert.deepEqual(changes, [
    { type: "settings" },
    { type: "secret", name: "discord_webhook" },
  ]);
  assert.equal((await settings.getContentSettings()).bufferTarget, 3);
});

test("a broken stored record is reported but can be overwritten from the CRM", async () => {
  const { settings, storeRaw } = makeSettings();
  storeRaw(SETTINGS_KEY, "{not json", { secret: false });
  await assert.rejects(
    settings.getContentSettings(),
    (e) => e.code === "SETTINGS_INVALID",
  );
  const { settings: saved } = await settings.saveContentSettings({
    enabled: false,
  });
  assert.deepEqual(saved, DEFAULT_SETTINGS);
});

test("mergeSettings replaces arrays and scalars", () => {
  assert.deepEqual(
    mergeSettings({ a: [1, 2], b: { c: 1, d: 2 } }, { a: [3], b: { c: 9 } }),
    {
      a: [3],
      b: { c: 9, d: 2 },
    },
  );
});

// Controller --------------------------------------------------------------

const fakeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

test("controller: secrets are write-only and audited without values", async () => {
  const { settings } = makeSettings();
  const audits = [];
  const controller = createContentAutomationController({
    settings,
    tests: {},
    audit: async (entry) => audits.push(entry),
  });
  const res = fakeRes();
  await controller.setSecret(
    {
      params: { name: "anthropic_api_key" },
      body: { value: API_KEY },
      user: { _id: "u1" },
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.ok(!JSON.stringify(res.body).includes(API_KEY), "response is masked");
  // writeAudit stores only actor/ip/user-agent from req, so check the rest.
  const recorded = audits.map(({ req: _req, ...entry }) => entry);
  assert.ok(!JSON.stringify(recorded).includes(API_KEY), "audit has no value");
  assert.equal(audits[0].action, "content_automation.secret.set");

  const bad = fakeRes();
  await controller.setSecret(
    { params: { name: "anthropic_api_key" }, body: { value: "x" } },
    bad,
  );
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, "INVALID_VALUE");
});

test("controller: settings update validates and audits before/after", async () => {
  const { settings } = makeSettings();
  const audits = [];
  const controller = createContentAutomationController({
    settings,
    tests: {},
    audit: async (entry) => audits.push(entry),
  });
  const res = fakeRes();
  await controller.update({ body: { settings: { enabled: true } } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.settings.enabled, true);
  assert.equal(audits[0].before.enabled, false);
  assert.equal(audits[0].after.enabled, true);

  const bad = fakeRes();
  await controller.update({ body: { settings: { bufferTarget: 99 } } }, bad);
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(Object.keys(bad.body.details), ["bufferTarget"]);
});

test("controller: provider tests get the settings service, unknown is 404", async () => {
  const { settings } = makeSettings();
  await settings.setSecret("anthropic_api_key", API_KEY);
  let seenKey;
  const controller = createContentAutomationController({
    settings,
    audit: async () => {},
    tests: {
      anthropic: async ({ getSecret }) => {
        seenKey = await getSecret("anthropic_api_key");
        return {
          provider: "anthropic",
          ok: true,
          message: "OK",
          durationMs: 1,
        };
      },
    },
  });
  const res = fakeRes();
  await controller.testProvider({ params: { provider: "anthropic" } }, res);
  assert.equal(res.body.data.ok, true);
  assert.equal(seenKey, API_KEY);

  const missing = fakeRes();
  await controller.testProvider({ params: { provider: "toString" } }, missing);
  assert.equal(missing.statusCode, 404);
});
