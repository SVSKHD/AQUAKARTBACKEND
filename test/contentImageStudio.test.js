import test from "node:test";
import assert from "node:assert/strict";
import {
  instagramStudioChannel,
  studioDraftStage,
  studioImageStage,
  studioPlanStage,
  studioProviderFor,
  studioWriteStage,
} from "../src/content/channels/instagram/stages.js";
import { CONTENT_CHANNELS } from "../src/content/channels/index.js";
import { DEFAULT_SETTINGS } from "../src/content/settings.js";
import {
  MAX_STUDIO_QUEUED,
  createImageStudio,
  studioView,
} from "../src/content/studio.js";
import { canSkip } from "../src/content/jobActions.js";
import {
  blogSettings,
  fakeUploader,
  pngOf,
} from "./support/contentBlogFakes.js";

// Image studio: Generate -> Claude concept -> GPT Image photo from the same
// scene -> real logo -> Instagram draft. OpenAI, Claude and Cloudinary are
// fakes: nothing leaves the process and nothing is published.

const CAPTION =
  "Is your tap water leaving white spots?\n\nHard water builds limescale on taps and kettles.\nA softener keeps it away.\n\nFollow @aquakart.co.in for more water tips.\n#HardWater #WaterSoftener #Hyderabad #AquaKart";

const CONCEPT = {
  eyebrow: "Water tip",
  headline: "Say goodbye to white spots",
  subline: "A softener protects taps, kettles and skin",
  scene:
    "A woman in a bright Hyderabad kitchen wiping a gleaming steel tap, morning light through the window",
  caption: CAPTION,
  altText: "A woman wiping a shiny tap with the headline on top",
};

const gen = (openai = {}, rest = {}) => ({
  ...DEFAULT_SETTINGS.imageGeneration,
  ...rest,
  openai: { ...DEFAULT_SETTINGS.imageGeneration.openai, ...openai },
});
const openaiSettings = (openai = { enabled: true }) => ({
  ...blogSettings(),
  imageGeneration: gen(openai),
});

test("the studio channel is registered and uses GPT Image only when OpenAI is on", () => {
  assert.equal(CONTENT_CHANNELS.instagram_studio, instagramStudioChannel);
  assert.equal(studioProviderFor(openaiSettings()), "openai");
  assert.equal(studioProviderFor(openaiSettings({ enabled: false })), null);
  // Gemini is never used for the studio, even when switched on.
  assert.equal(
    studioProviderFor({
      imageGeneration: gen(
        { enabled: true },
        { provider: "gemini", geminiImagesEnabled: true },
      ),
    }),
    null,
  );
  assert.equal(studioProviderFor({}), null);
});

test("studio stages: Claude writes the concept, GPT Image draws the same scene, the draft waits for approval", async () => {
  const job = {
    key: "2026-12-09:studio-req12345",
    attempts: 0,
    studio: {
      topic: "Hard water stains on taps",
      note: "Kitchen, morning",
      requestedBy: "Ravi",
    },
  };
  const plan = (
    await studioPlanStage({
      job,
      deps: {
        recentImages: {
          list: async () => [{ scene: "A technician servicing an RO filter" }],
        },
      },
    })
  ).output;
  assert.equal(plan.topic, "Hard water stains on taps");
  assert.equal(plan.concept, null);
  assert.deepEqual(plan.recentScenes, ["A technician servicing an RO filter"]);

  let asked;
  const write = (
    await studioWriteStage({
      outputs: { plan },
      deps: {
        claudeJson: async (args) => {
          asked = args;
          return { data: CONCEPT, model: "claude-haiku-5-5", usage: {} };
        },
      },
    })
  ).output;
  assert.match(asked.prompt, /Hard water stains on taps/);
  assert.match(asked.prompt, /Kitchen, morning/);
  assert.match(asked.prompt, /technician servicing an RO filter/);
  assert.equal(write.banner.headline, CONCEPT.headline);
  assert.equal(write.scene, CONCEPT.scene);
  assert.equal(write.conceptReused, false);

  const calls = [];
  const image = (
    await studioImageStage({
      job,
      outputs: { plan, write },
      settings: openaiSettings(),
      deps: {
        uploader: fakeUploader(),
        imageService: {
          generate: async (request) => {
            calls.push(request);
            return {
              buffer: await pngOf(),
              url: "https://res.cloudinary.com/demo/ai.webp",
              model: "gpt-image-2.6-flare",
              key: request.key,
              costUsd: 0.04,
            };
          },
        },
      },
    })
  ).output;
  assert.equal(calls.length, 1, "one paid request");
  assert.equal(calls[0].key, "2026-12-09:studio-req12345:image:v0");
  assert.equal(calls[0].purpose, "instagram_studio");
  assert.equal(calls[0].size, "1024x1024");
  // The picture is made from Claude's scene.
  assert.match(calls[0].prompt, /wiping a gleaming steel tap/);
  assert.equal(image.provider, "openai");
  assert.equal(image.costUsd, 0.04);

  const created = [];
  const draft = await studioDraftStage({
    job,
    outputs: {
      plan,
      write,
      image,
      brand: {
        url: "https://res.cloudinary.com/demo/sq.jpg",
        sha256: "a".repeat(64),
      },
    },
    deps: {
      download: async () => Buffer.from("jpeg"),
      drafts: { uploadBanner: async () => ({ media: { mediaId: "m1" } }) },
      social: {
        createDraft: async (args) => {
          created.push(args);
          return { post: { postId: "p1", status: "draft" } };
        },
      },
    },
  });
  assert.equal(draft.output.postId, "p1");
  assert.equal(created[0].caption, CAPTION);
  assert.equal(created[0].scheduledFor, undefined);
  assert.equal(created[0].reelArtwork, false);
  assert.match(created[0].idempotencyKey, /:social:/);
  assert.equal(created[0].origin.contentJob, job.key);
  assert.equal(created[0].origin.imageProvider, "openai");
  assert.match(created[0].notes, /Image studio by Ravi/);
});

test("same-concept requeue: Claude is not asked again", async () => {
  const job = {
    key: "2026-12-09:studio-req99999",
    studio: { topic: "Hard water", concept: CONCEPT, fromJob: "x" },
  };
  const plan = (
    await studioPlanStage({
      job,
      deps: { recentImages: { list: async () => assert.fail("no lookup") } },
    })
  ).output;
  assert.equal(plan.concept.scene, CONCEPT.scene);
  const write = (
    await studioWriteStage({
      outputs: { plan },
      deps: { claudeJson: async () => assert.fail("Claude must not run") },
    })
  ).output;
  assert.equal(write.conceptReused, true);
  assert.equal(write.scene, CONCEPT.scene);
  assert.equal(write.banner.headline, CONCEPT.headline);
});

test("studio from a blog uses the blog's title and summary", async () => {
  const plan = (
    await studioPlanStage({
      job: {
        key: "k",
        studio: { blogId: "a".repeat(24) },
      },
      deps: {
        recentImages: { list: async () => [] },
        repo: {
          loadBlogForBanner: async () => ({
            _id: "a".repeat(24),
            title: "RO vs UV: which purifier?",
            shortDescription: "How to choose",
          }),
        },
      },
    })
  ).output;
  assert.equal(plan.topic, "RO vs UV: which purifier?");
  assert.equal(plan.blog.shortDescription, "How to choose");
});

test("studio image with OpenAI off fails as pending configuration, without a request", async () => {
  await assert.rejects(
    studioImageStage({
      job: { key: "k" },
      outputs: { write: { scene: CONCEPT.scene } },
      settings: openaiSettings({ enabled: false }),
      deps: {
        imageService: { generate: async () => assert.fail("no request") },
      },
    }),
    (error) => error.code === "PENDING_CONFIGURATION" && !error.retryable,
  );
});

// --- queue -----------------------------------------------------------------

const memoryJobs = () => {
  const rows = [];
  const outputs = new Map();
  return {
    rows,
    outputs,
    findJob: async (key) => rows.find((row) => row.key === key) || null,
    listJobs: async (limit) => [...rows].reverse().slice(0, limit),
    countQueued: async () =>
      rows.filter((row) => row.kind === "studio" && row.status === "planned")
        .length,
    outputsFor: async (ids) =>
      new Map(
        ids
          .filter((id) => outputs.has(String(id)))
          .map((id) => [String(id), outputs.get(String(id))]),
      ),
  };
};

const studioFor = ({
  enabled = true,
  ready = true,
  remainingUsd = 40,
  usedToday = 0,
} = {}) => {
  const jobs = memoryJobs();
  const runs = [];
  const studio = createImageStudio({
    jobs,
    store: {
      ensureSlotJob: async (job) => {
        if (jobs.rows.some((row) => row.key === job.key))
          return { created: false };
        jobs.rows.push({
          _id: `id${jobs.rows.length + 1}`,
          ...job,
          status: "planned",
          history: [],
        });
        return { created: true };
      },
    },
    settingsService: {
      getContentSettings: async () => ({
        enabled,
        timezone: "Asia/Kolkata",
      }),
    },
    imageService: {
      validateConfig: async () => ({
        ready,
        problems: ready ? [] : ["OpenAI image generation is off"],
        budget: { remainingUsd, usedToday, dailyLimit: 10 },
      }),
      estimate: async () => ({ usd: 0.05 }),
    },
    runScheduledJob: async (key) => {
      runs.push(key);
      return { started: true };
    },
    clock: () => Date.parse("2026-12-09T05:00:00Z"),
  });
  return { studio, jobs, runs };
};

test("Generate queues one studio job and starts the blog job; the same press twice queues nothing new", async () => {
  const { studio, jobs, runs } = studioFor();
  const first = await studio.request(
    { requestId: "press-0001", topic: "Hard water stains" },
    { actor: "Ravi" },
  );
  assert.equal(first.created, true);
  assert.equal(first.job.key, "2026-12-09:studio-press-0001");
  assert.equal(first.estimateUsd, 0.05);
  assert.equal(jobs.rows[0].channel, "instagram_studio");
  assert.equal(jobs.rows[0].kind, "studio");
  assert.equal(jobs.rows[0].studio.requestedBy, "Ravi");
  assert.deepEqual(runs, ["content-automation"]);

  const again = await studio.request({
    requestId: "press-0001",
    topic: "Hard water stains",
  });
  assert.equal(again.created, false);
  assert.equal(jobs.rows.length, 1);
  assert.equal(runs.length, 1);
});

test("Generate is refused before queueing when it can't run or pay", async () => {
  const cases = [
    [{ enabled: false }, "AUTOMATION_OFF"],
    [{ ready: false }, "PENDING_CONFIGURATION"],
    [{ remainingUsd: 0.01 }, "BUDGET_EXCEEDED"],
    [{ usedToday: 10 }, "DAILY_LIMIT"],
  ];
  for (const [options, code] of cases) {
    const { studio, jobs } = studioFor(options);
    await assert.rejects(
      studio.request({ requestId: "press-0002", topic: "x" }),
      (error) => error.code === code,
    );
    assert.equal(jobs.rows.length, 0, code);
  }
  const { studio } = studioFor();
  await assert.rejects(
    studio.request({ requestId: "short", topic: "x" }),
    (error) => error.code === "INVALID_REQUEST_ID",
  );
  await assert.rejects(
    studio.request({ requestId: "press-0003" }),
    (error) => error.code === "INVALID_REQUEST" && Boolean(error.details.topic),
  );
  await assert.rejects(
    studio.request({ requestId: "press-0004", blogId: "nope" }),
    (error) =>
      error.code === "INVALID_REQUEST" && Boolean(error.details.blogId),
  );
});

test("the queue holds at most MAX_STUDIO_QUEUED waiting jobs", async () => {
  const { studio } = studioFor();
  for (let i = 0; i < MAX_STUDIO_QUEUED; i += 1)
    await studio.request({ requestId: `press-10${i}0`, topic: "x" });
  await assert.rejects(
    studio.request({ requestId: "press-9999", topic: "x" }),
    (error) => error.code === "QUEUE_FULL",
  );
});

test("requeue: same concept keeps Claude's concept, new concept doesn't; a waiting job can't be requeued", async () => {
  const { studio, jobs } = studioFor();
  await studio.request({
    requestId: "press-0100",
    topic: "Hard water",
    note: "kitchen",
  });
  const source = jobs.rows[0];
  await assert.rejects(
    studio.requeue(source.key, {
      mode: "new_concept",
      requestId: "press-0101",
    }),
    (error) => error.code === "STILL_QUEUED",
  );

  source.status = "drafted";
  await assert.rejects(
    studio.requeue(source.key, {
      mode: "same_concept",
      requestId: "press-0102",
    }),
    (error) => error.code === "NO_CONCEPT",
  );
  jobs.outputs.set(source._id, {
    write: {
      banner: {
        eyebrow: CONCEPT.eyebrow,
        headline: CONCEPT.headline,
        subline: CONCEPT.subline,
      },
      scene: CONCEPT.scene,
      caption: CONCEPT.caption,
      altText: CONCEPT.altText,
    },
  });
  const same = await studio.requeue(source.key, {
    mode: "same_concept",
    requestId: "press-0103",
  });
  assert.equal(same.created, true);
  const copy = jobs.rows.find((row) => row.key === same.job.key);
  assert.deepEqual(copy.studio.concept, CONCEPT);
  assert.equal(copy.studio.fromJob, source.key);
  assert.equal(copy.studio.note, "kitchen");
  assert.equal(same.job.sameConcept, true);

  const fresh = await studio.requeue(source.key, {
    mode: "new_concept",
    requestId: "press-0104",
  });
  const second = jobs.rows.find((row) => row.key === fresh.job.key);
  assert.equal(second.studio.concept, undefined);
  assert.equal(second.studio.topic, "Hard water");

  await assert.rejects(
    studio.requeue(source.key, { mode: "bogus", requestId: "press-0105" }),
    (error) => error.code === "INVALID_MODE",
  );
});

test("queue rows show the concept, the GPT photo, the final post and the allowed actions", () => {
  const job = {
    _id: "j1",
    key: "2026-12-09:studio-press-0001",
    kind: "studio",
    status: "drafted",
    date: "2026-12-09",
    slot: "studio-press-0001",
    studio: { topic: "Hard water", requestedBy: "Ravi" },
    history: [],
  };
  const view = studioView(job, {
    write: {
      banner: { headline: CONCEPT.headline },
      scene: CONCEPT.scene,
      caption: CAPTION,
    },
    image: { url: "https://x/raw.webp", costUsd: 0.042, model: "flare" },
    brand: { url: "https://x/final.jpg" },
    draft: { postId: "p1" },
  });
  assert.equal(view.concept.headline, CONCEPT.headline);
  assert.equal(view.photoUrl, "https://x/raw.webp");
  assert.equal(view.finalUrl, "https://x/final.jpg");
  assert.equal(view.costUsd, 0.042);
  assert.equal(view.socialPostId, "p1");
  assert.deepEqual(view.actions, {
    retry: false,
    cancel: false,
    runNow: false,
    requeue: true,
    sameConcept: true,
  });
  // Waiting studio jobs can be cancelled; other kinds keep their rules.
  assert.equal(canSkip({ kind: "studio", status: "planned" }), true);
  assert.equal(canSkip({ kind: "social", status: "planned" }), false);
});

test("studio concept: a scene naming several products may be longer than a festival scene", async () => {
  const {
    studioSchema,
    festivalSchema,
    buildStudioPrompt,
    STUDIO_SCENE_TARGET,
  } = await import("../src/content/channels/instagram/prompts.js");
  const concept = {
    eyebrow: "Water tip",
    headline: "Softener and sand filter together",
    subline: "Clear, soft water for the whole home",
    scene:
      "A bright utility area of an Indian home: a tall blue water softener cylinder with its brine tank stands on the left, and a sand filter vessel with a multiport valve stands beside it on the right, both connected by neat white pipes. ".repeat(
        3,
      ),
    caption:
      "Hard water and muddy water need two different fixes. A sand filter removes dirt and silt; a softener removes hardness. Follow @aquakart.co.in for more water tips. #WaterSoftener #SandFilter #AquaKart",
    altText: "A water softener and a sand filter installed side by side.",
  };
  assert.ok(concept.scene.length > 400);
  assert.equal(festivalSchema.safeParse(concept).success, false);
  assert.equal(studioSchema.safeParse(concept).success, true);
  const prompt = buildStudioPrompt({
    topic: "Softener with sand filter",
    note: "with softener and sand filter in the image",
  });
  assert.match(prompt, new RegExp(`at most ${STUDIO_SCENE_TARGET} characters`));
  assert.match(prompt, /include every one of them, each clearly visible/);
  assert.doesNotMatch(
    buildStudioPrompt({ topic: "RO service" }),
    /include every one of them/,
  );
});
