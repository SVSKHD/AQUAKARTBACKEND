import test from "node:test";
import assert from "node:assert/strict";
import {
  allocate,
  deficitFocus,
  focusOf,
  matchesGroup,
  sequence,
  slotFocus,
  slotPlan,
} from "../src/content/channels/blog/topicMix.js";
import { focusFilter, wordPattern } from "../src/content/channels/blog/repo.js";
import { planStage } from "../src/content/channels/blog/stages.js";
import { buildTopicsPrompt } from "../src/content/channels/blog/prompts.js";
import { DEFAULT_SETTINGS, validateSettings } from "../src/content/settings.js";
import {
  blogSettings,
  fakeClaude,
  fakeRepo,
} from "./support/contentBlogFakes.js";

const MIX = DEFAULT_SETTINGS.topicMix;
const THREE_SLOTS = DEFAULT_SETTINGS.slots;
const settingsWithMix = (extra = {}) => ({
  ...blogSettings(),
  slots: THREE_SLOTS,
  topicMix: MIX,
  ...extra,
});

test("70/30 over 3 slots: morning and evening softeners/filters, afternoon RO", () => {
  assert.deepEqual(allocate([70, 30], 3), [2, 1]);
  assert.deepEqual(sequence([2, 1]), [0, 1, 0]);
  assert.deepEqual(slotPlan(settingsWithMix()), [
    { slot: "morning", focus: "softeners-filters" },
    { slot: "afternoon", focus: "ro" },
    { slot: "evening", focus: "softeners-filters" },
  ]);
  // other slot counts keep the share as close as whole posts allow
  assert.deepEqual(allocate([70, 30], 5), [4, 1]);
  assert.deepEqual(allocate([70, 30], 6), [4, 2]);
  assert.deepEqual(allocate([0, 100], 3), [0, 3]);
  assert.equal(slotFocus(settingsWithMix(), "buffer-1"), null);
  assert.equal(
    slotFocus(
      { ...settingsWithMix(), topicMix: { ...MIX, enabled: false } },
      "morning",
    ),
    null,
  );
});

test("keywords match whole words only", () => {
  const [soft, ro] = MIX.groups;
  assert.equal(
    matchesGroup(ro, { title: "Best RO purifier for Hyderabad" }),
    true,
  );
  assert.equal(
    matchesGroup(ro, { title: "Pressure sand filter guide" }),
    false,
  );
  assert.equal(
    matchesGroup(soft, { title: "Pressure sand filter guide" }),
    true,
  );
  assert.equal(
    focusOf({ title: "Iron filter for borewell" }, MIX.groups),
    "softeners-filters",
  );
  assert.equal(focusOf({ title: "x", focus: "ro" }, MIX.groups), "ro");
  assert.equal(focusOf({ title: "Monsoon tips" }, MIX.groups), null);
  assert.ok(new RegExp(wordPattern("ro"), "i").test("RO membrane"));
  assert.ok(!new RegExp(wordPattern("ro"), "i").test("pressure"));
  assert.ok(!new RegExp(wordPattern("a.b"), "i").test("axb"));
  const filter = focusFilter({ id: "ro", keywords: ["ro"] });
  assert.deepEqual(filter.$or[0], { focus: "ro" });
});

test("spare posts take the focus furthest below its share", () => {
  const s = settingsWithMix();
  const recent = (soft, ro) => [
    ...Array.from({ length: soft }, () => ({ title: "Water softener tips" })),
    ...Array.from({ length: ro }, () => ({ title: "RO purifier tips" })),
  ];
  assert.equal(deficitFocus(s, []).id, "softeners-filters");
  assert.equal(deficitFocus(s, recent(8, 2)).id, "ro"); // RO 20% < 30%
  assert.equal(deficitFocus(s, recent(5, 5)).id, "softeners-filters");
});

test("plan picks and asks for topics within the slot's focus", async () => {
  const repo = fakeRepo({
    topics: [
      {
        title: "How to choose an RO water purifier",
        keyword: "ro purifier",
        slug: "ro-1",
      },
      {
        title: "Water softener salt explained",
        keyword: "softener salt",
        slug: "soft-1",
      },
    ],
  });
  const morning = await planStage({
    job: { _id: "j1", key: "2026-12-11:morning", slot: "morning" },
    settings: settingsWithMix(),
    deps: {
      repo,
      claudeJson: fakeClaude(),
      clock: () => Date.parse("2026-12-11T00:00:00Z"),
    },
  });
  assert.equal(morning.output.title, "Water softener salt explained");
  assert.equal(morning.output.focus, "softeners-filters");

  // afternoon: RO
  const afternoon = await planStage({
    job: { _id: "j2", key: "2026-12-11:afternoon", slot: "afternoon" },
    settings: settingsWithMix(),
    deps: {
      repo,
      claudeJson: fakeClaude(),
      clock: () => Date.parse("2026-12-11T00:00:00Z"),
    },
  });
  assert.equal(afternoon.output.focus, "ro");
  assert.match(afternoon.output.title, /RO/);

  // evening: no softener topic left → Claude is asked for that focus
  const claudeJson = fakeClaude({
    topics: [
      {
        title: "Sand Filter Backwash: How Often and Why",
        primaryKeyword: "sand filter backwash",
        cluster: "Sand filters",
        searchIntent: "informational",
      },
      {
        title: "Iron Filter vs Water Softener for Borewell Water",
        primaryKeyword: "iron filter borewell",
        cluster: "Iron filters",
        searchIntent: "commercial",
      },
      {
        title: "Signs Your Water Softener Resin Needs Replacing",
        primaryKeyword: "softener resin",
        cluster: "Softeners",
        searchIntent: "informational",
      },
      {
        title: "Hard Water Stains on Taps: Causes and Fixes",
        primaryKeyword: "hard water stains",
        cluster: "Hard water",
        searchIntent: "informational",
      },
    ],
  });
  const evening = await planStage({
    job: { _id: "j3", key: "2026-12-11:evening", slot: "evening" },
    settings: settingsWithMix(),
    deps: { repo, claudeJson, clock: () => Date.parse("2026-12-11T00:00:00Z") },
  });
  assert.equal(claudeJson.calls.length, 1);
  assert.match(
    claudeJson.calls[0].prompt,
    /Every topic must be about: Water softeners, sand filters and iron filters/,
  );
  assert.equal(evening.output.focus, "softeners-filters");
  assert.ok(
    repo.state.topics.filter((t) => t.focus === "softeners-filters").length >=
      3,
  );
});

test("plan falls back to any topic when the focus has none", async () => {
  const repo = fakeRepo({
    topics: [
      {
        title: "Monsoon water safety tips",
        keyword: "monsoon water",
        slug: "m-1",
      },
    ],
  });
  const result = await planStage({
    job: { _id: "j1", key: "2026-12-11:afternoon", slot: "afternoon" },
    settings: settingsWithMix(),
    deps: {
      repo,
      // Claude suggests nothing usable for RO
      claudeJson: fakeClaude({ topics: [] }),
      clock: () => Date.parse("2026-12-11T00:00:00Z"),
    },
  });
  assert.equal(result.output.title, "Monsoon water safety tips");
  assert.equal(result.output.focus, null);
  assert.ok(result.output.notes.some((n) => /using any topic/.test(n)));
});

test("no mix configured: same behaviour as before", async () => {
  const repo = fakeRepo({
    topics: [
      {
        title: "How to choose an RO water purifier",
        keyword: "ro",
        slug: "ro-1",
      },
    ],
  });
  const result = await planStage({
    job: { _id: "j1", key: "2026-12-11:afternoon" },
    settings: blogSettings(),
    deps: {
      repo,
      claudeJson: fakeClaude(),
      clock: () => Date.parse("2026-12-11T00:00:00Z"),
    },
  });
  assert.equal(result.output.focus, null);
  assert.deepEqual(repo.state.reserveCalls, [null]);
});

test("topic mix settings are checked", () => {
  assert.ok(validateSettings(DEFAULT_SETTINGS));
  const bad = structuredClone(DEFAULT_SETTINGS);
  bad.topicMix.groups[1].id = bad.topicMix.groups[0].id;
  assert.throws(() => validateSettings(bad));
  const zero = structuredClone(DEFAULT_SETTINGS);
  zero.topicMix.groups.forEach((g) => {
    g.weight = 0;
  });
  assert.throws(() => validateSettings(zero));
  assert.match(
    buildTopicsPrompt({
      month: "Dec",
      categories: [],
      existingTitles: [],
      existingTopics: [],
      count: 10,
    }),
    /^Suggest 10 new blog topics/,
  );
});
