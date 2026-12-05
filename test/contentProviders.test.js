import test from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_SETTINGS } from "../src/content/settings.js";
import {
  testAnthropic,
  toProviderError,
} from "../src/content/providers/anthropic.js";
import { testCloudflare } from "../src/content/providers/cloudflare.js";
import { testGemini } from "../src/content/providers/gemini.js";
import { testDiscord } from "../src/content/providers/discord.js";

// No real network: every provider gets a fake client or fetch.

const TOKEN = "cf-token-SECRET-0123456789abcdef";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const secrets = (values) => async (name) => values[name] ?? null;
const settings = async () => structuredClone(DEFAULT_SETTINGS);

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("anthropic: not configured makes no request", async () => {
  let called = false;
  const result = await testAnthropic({
    getSecret: secrets({}),
    clientFactory: () => {
      called = true;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.detail.code, "NOT_CONFIGURED");
  assert.equal(called, false);
});

test("anthropic: tiny request with the stored model and key", async () => {
  let request;
  let options;
  const result = await testAnthropic({
    getSecret: secrets({
      anthropic_api_key: "sk-ant-key",
      anthropic_model: "claude-haiku-5-5",
    }),
    clientFactory: (apiKey, opts) => {
      assert.equal(apiKey, "sk-ant-key");
      options = opts;
      return {
        messages: {
          create: async (body) => {
            request = body;
            return {
              model: "claude-haiku-5-5",
              stop_reason: "end_turn",
              content: [],
            };
          },
        },
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(request.model, "claude-haiku-5-5");
  assert.ok(request.max_tokens <= 256);
  assert.equal(options.maxRetries, 0);
  assert.match(result.message, /claude-haiku-5-5/);
});

test("anthropic: SDK errors become short codes without the key", async () => {
  const sdkError = (Cls, message) => {
    const error = Object.create(Cls.prototype);
    error.message = message;
    return error;
  };
  assert.equal(
    toProviderError(sdkError(Anthropic.AuthenticationError, "x"), "m").code,
    "AUTH",
  );
  assert.equal(
    toProviderError(sdkError(Anthropic.NotFoundError, "x"), "claude-nope")
      .message,
    'Model "claude-nope" was not found',
  );
  assert.equal(
    toProviderError(sdkError(Anthropic.RateLimitError, "x"), "m").code,
    "RATE_LIMITED",
  );
  assert.equal(
    toProviderError(sdkError(Anthropic.APIConnectionTimeoutError, "x"), "m")
      .code,
    "TIMEOUT",
  );

  const result = await testAnthropic({
    getSecret: secrets({
      anthropic_api_key: "sk-ant-secret-value",
      anthropic_model: "m",
    }),
    clientFactory: () => ({
      messages: {
        create: async () => {
          throw sdkError(Anthropic.AuthenticationError, "invalid x-api-key");
        },
      },
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.detail.code, "AUTH");
  assert.ok(!JSON.stringify(result).includes("sk-ant-secret-value"));
});

test("cloudflare: one embedding call on the account with a bearer token", async () => {
  let seen;
  const result = await testCloudflare({
    getSecret: secrets({
      cloudflare_account_id: ACCOUNT,
      cloudflare_api_token: TOKEN,
    }),
    getContentSettings: settings,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return jsonResponse(200, {
        success: true,
        result: { data: [[0.1, 0.2, 0.3]] },
      });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(
    seen.url,
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/baai/bge-base-en-v1.5`,
  );
  assert.equal(seen.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(seen.init.signal, "request has a timeout signal");
  assert.match(result.message, /3 dimensions/);
});

test("cloudflare: auth failures are reported, token never echoed", async () => {
  const result = await testCloudflare({
    getSecret: secrets({
      cloudflare_account_id: ACCOUNT,
      cloudflare_api_token: TOKEN,
    }),
    getContentSettings: settings,
    fetchImpl: async () =>
      jsonResponse(403, {
        success: false,
        errors: [{ message: "Authentication error" }],
      }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.detail.code, "AUTH");
  assert.match(result.message, /Authentication error/);
  assert.ok(!JSON.stringify(result).includes(TOKEN));

  const missing = await testCloudflare({
    getSecret: secrets({ cloudflare_account_id: ACCOUNT }),
    getContentSettings: settings,
    fetchImpl: async () => assert.fail("must not call"),
  });
  assert.equal(missing.detail.code, "NOT_CONFIGURED");
});

test("gemini: checks the configured image model with the shared key", async () => {
  let seen;
  const ok = await testGemini({
    getSecret: secrets({ gemini_api_key: "AIza-key" }),
    getContentSettings: settings,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return jsonResponse(200, { name: "models/gemini-2.5-flash-image" });
    },
  });
  assert.equal(ok.ok, true);
  assert.match(seen.url, /\/models\/gemini-2\.5-flash-image$/);
  assert.equal(seen.init.headers["x-goog-api-key"], "AIza-key");

  const notFound = await testGemini({
    getSecret: secrets({ gemini_api_key: "AIza-key" }),
    getContentSettings: settings,
    fetchImpl: async () =>
      jsonResponse(404, { error: { message: "not found" } }),
  });
  assert.equal(notFound.ok, false);
  assert.match(notFound.message, /was not found/);
});

test("discord: posts a test message that cannot ping anyone", async () => {
  let body;
  let url;
  const result = await testDiscord({
    getSecret: secrets({
      discord_webhook: "https://discord.com/api/webhooks/1/abc",
    }),
    fetchImpl: async (target, init) => {
      url = target;
      body = JSON.parse(init.body);
      return jsonResponse(200, { id: "1" });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(url, "https://discord.com/api/webhooks/1/abc?wait=true");
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.match(body.content, /test alert/);
});
