import test from "node:test";
import assert from "node:assert/strict";
import {
  repairOverruns,
  repairingParser,
  shortenText,
} from "../src/content/providers/structuredRepair.js";
import { createClaudeJson } from "../src/content/providers/claude.js";
import {
  articleSchema,
  bannerSchema,
} from "../src/content/channels/blog/prompts.js";

const banner = (subline) => ({
  imageAlt: "Water softener installed in a Hyderabad home kitchen",
  banner: {
    eyebrow: "Softener guide",
    headline: "How a water softener ends hard water scaling",
    subline,
    scene:
      "A bright Hyderabad kitchen with a compact water softener under the sink and clear running water.",
  },
});

const LONG_SUBLINE =
  "Stop white scale on taps, geysers and tiles for good with a softener sized for your borewell water";

test("shortenText cuts at a word boundary and drops dangling punctuation", () => {
  assert.equal(
    shortenText("Pure water, happy homes", 40),
    "Pure water, happy homes",
  );
  assert.equal(shortenText("Pure water, happy homes", 12), "Pure water");
  assert.equal(shortenText("nospaceshereatall", 5), null);
  const cut = shortenText(LONG_SUBLINE, 90);
  assert.ok(cut.length <= 90);
  assert.ok(LONG_SUBLINE.startsWith(cut));
  assert.ok(!/\s$/.test(cut));
});

test("an overlong banner subline is shortened instead of failing the step", () => {
  assert.ok(LONG_SUBLINE.length > 90);
  let seen = null;
  const parse = repairingParser(bannerSchema, (paths) => (seen = paths));
  const data = parse(JSON.stringify(banner(LONG_SUBLINE)));
  assert.ok(data.banner.subline.length <= 90);
  assert.deepEqual(seen, ["banner.subline"]);
});

test("extra list items are dropped; valid replies are untouched", () => {
  const raw = { tags: ["a1", "b2", "c3", "d4", "e5"] };
  const fixed = repairOverruns(raw, [
    { code: "too_big", origin: "array", maximum: 3, path: ["tags"] },
  ]);
  assert.deepEqual(fixed.data.tags, ["a1", "b2", "c3"]);
  assert.deepEqual(raw.tags.length, 5, "input is not mutated");
  let called = false;
  const parse = repairingParser(bannerSchema, () => (called = true));
  parse(JSON.stringify(banner("Soft water for every tap in your home")));
  assert.equal(called, false);
});

test("long fields, too-short text and other errors still fail (stage retries)", () => {
  assert.equal(
    repairOverruns({ html: "x ".repeat(30000) }, [
      { code: "too_big", origin: "string", maximum: 40000, path: ["html"] },
    ]),
    null,
  );
  const parse = repairingParser(bannerSchema);
  assert.throws(
    () => parse(JSON.stringify(banner("Too short"))),
    /Failed to parse structured output: banner\.subline/,
  );
  // One repairable and one not → nothing repaired, still fails.
  const both = banner(LONG_SUBLINE);
  both.banner.eyebrow = "";
  assert.throws(() => parse(JSON.stringify(both)), /structured output/);
  assert.throws(() => parse("{not json"), /as JSON/);
  // The article slug has no spaces, so it is never cut.
  assert.equal(
    repairOverruns({ slug: "a".repeat(80) }, [
      { code: "too_big", origin: "string", maximum: 75, path: ["slug"] },
    ]),
    null,
  );
  assert.ok(articleSchema);
});

test("Claude JSON call passes the repairing parser and reports repaired fields", async () => {
  const claudeJson = createClaudeJson({
    getSecret: async (name) =>
      name === "anthropic_api_key" ? "sk-test-key-123456789012" : null,
    clientFactory: () => ({
      messages: {
        parse: async (body) => ({
          stop_reason: "end_turn",
          parsed_output: body.output_config.format.parse(
            JSON.stringify(banner(LONG_SUBLINE)),
          ),
          usage: {},
        }),
      },
    }),
  });
  const result = await claudeJson({ prompt: "p", schema: bannerSchema });
  assert.ok(result.data.banner.subline.length <= 90);
  assert.deepEqual(result.repaired, ["banner.subline"]);

  const failing = createClaudeJson({
    getSecret: async () => "sk-test-key-123456789012",
    clientFactory: () => ({
      messages: {
        parse: async (body) => {
          body.output_config.format.parse(JSON.stringify(banner("short")));
        },
      },
    }),
  });
  await assert.rejects(failing({ prompt: "p", schema: bannerSchema }), {
    code: "INVALID_OUTPUT",
  });
});
