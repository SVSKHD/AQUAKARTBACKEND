import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { createInstagramTools } from "../src/services/mcp/instagramTools.js";
import { createSocialTools } from "../src/services/mcp/socialTools.js";
import { GraphError } from "../src/services/mcp/instagramGraph.js";
import {
  errorRecord,
  publishOutcomeOf,
  sanitizeText,
} from "../src/services/mcp/metaErrors.js";
import {
  ENCODING_PROFILES,
  audioModeOf,
  normalizeReelConfig,
  reelConfigHash,
} from "../src/social/reels/settings.js";
import {
  buildRenderArgs,
  checkReelProbe,
  hasEditList,
  moovBeforeMdat,
  parseKeyframes,
} from "../src/social/reels/ffmpeg.js";
import { NO_TRACK_NOTE, createReelService } from "../src/social/reels/reels.js";
import { createPublishScheduler } from "../src/social/publishSchedule.js";
import { publishStateOf } from "../src/social/views.js";
import { createStoryPublisher } from "../src/social/storyPublisher.js";
import {
  createClock,
  createFakeGraph,
  createFakeUploader,
  createMemoryStore,
  ctxFor,
  runnerFor,
  testConfig,
} from "./support/mcpFakes.js";
import { pngOf } from "./support/driveFakes.js";

// Social Automation V3, M1 (publishing reliability): encoding profiles and
// the full FFprobe/MP4 check, the three audio modes and the silent default,
// recovery of stuck renders and publishes, lease owners, fresh attempts,
// Meta error details, publish states, share_to_feed, campaign media id and
// Story verification. Fake Meta/Cloudinary/MongoDB; no FFmpeg here (the
// real-FFmpeg checks run in Docker: npm run reels:docker-test).

const STAFF = ctxFor([], {
  clientId: "crm",
  adminUserId: "64b0000000000000000000aa",
});
const SOCIAL = ctxFor(["social:read", "social:write", "blog:upload"]);
const CAPTION =
  "Soft water, happy skin. Ask us about softeners for your home. #Aquakart #SoftWater";
const AUDIO = {
  _id: "64c000000000000000000001",
  title: "Calm water",
  durationSec: 42,
  format: "mp3",
  sha256: "a".repeat(64),
  status: "active",
};

const mp4Like = (seed) =>
  Buffer.concat([
    Buffer.from([0, 0, 0, 16]),
    Buffer.from("ftypisom"),
    Buffer.alloc(4),
    Buffer.from([0, 0, 0, 8]),
    Buffer.from("moov"),
    Buffer.from([0, 0, 0, 12]),
    Buffer.from("mdat"),
    Buffer.from(String(seed).slice(0, 4).padEnd(4, "x")),
  ]);

const rejects = (promise, code) =>
  assert.rejects(
    promise,
    (error) =>
      error.code === code ||
      assert.fail(`expected ${code}, got ${error.code}: ${error.message}`),
  );

const setup = ({ settings = {}, library = [] } = {}) => {
  const clock = createClock("2026-12-14T04:00:00.000Z");
  const store = createMemoryStore(clock);
  const uploader = createFakeUploader();
  const graph = createFakeGraph(clock);
  const config = testConfig();
  const runOperation = runnerFor(store, clock);
  const audit = async () => {};
  const log = { log: () => {}, error: () => {} };
  const blogTools = createBlogTools({
    store,
    uploader,
    runOperation,
    config,
    now: clock.now,
    audit,
    log,
  });
  const instagramTools = createInstagramTools({
    store,
    uploader,
    graph,
    runOperation,
    config,
    now: clock.now,
    sleep: async () => {},
    audit,
  });
  const social = createSocialTools({
    store,
    blogTools,
    instagramTools,
    runOperation,
    config,
    now: clock.now,
    audit,
    log,
    fetchMediaBytes: async (media) => pngOf(1080, 1080, media.sha256),
  });
  const renders = [];
  const renderer = {
    fail: null,
    render: async ({ config: c, comment, profile }) => {
      renders.push({ config: c, profile });
      if (renderer.fail) throw renderer.fail;
      return {
        buffer: mp4Like(comment),
        summary: {
          profile,
          durationSec: c.durationSec,
          width: 1080,
          height: 1920,
          fps: 30,
          videoCodec: "h264",
          videoProfile: "High",
          audioCodec: c.audio || c.silentTrack !== "none" ? "aac" : null,
          hasAudio: Boolean(c.audio || c.silentTrack !== "none"),
        },
      };
    },
  };
  const storage = {
    uploadVideo: async (buffer, { publicId }) => ({
      publicId,
      url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp4`,
    }),
    destroyVideo: async () => ({ result: "ok" }),
  };
  const state = { settings: { social: { reels: { ...settings } } }, library };
  const reels = createReelService({
    store,
    audioLibrary: {
      load: async (id) => {
        const found = [AUDIO, ...state.library].find((a) => a._id === id);
        if (!found)
          throw Object.assign(new Error("no"), { code: "AUDIO_NOT_FOUND" });
        return found;
      },
      recommend: async () =>
        state.library.map((a) => ({
          audio: { ...a, audioId: a._id },
          reasons: ["fits"],
        })),
      markUsed: async () => {},
    },
    renderer,
    storage,
    fetchImage: async () => pngOf(1080, 1080, "img"),
    fetchAudio: async () => Buffer.from("ID3audio"),
    getSettings: async () => state.settings,
    clock: clock.now,
    log,
  });
  const scheduler = createPublishScheduler({
    store,
    socialTools: social,
    config,
    getSettings: async () => state.settings,
    clock: clock.now,
    log,
  });
  const newPost = async (overrides = {}) => {
    const sha = createHash("sha256").update(randomBytes(16)).digest("hex");
    const media = await store.createMedia({
      sha256: sha,
      publicId: `Blogs/mcp_${sha.slice(0, 32)}`,
      secureUrl: `https://res.cloudinary.com/demo/image/upload/Blogs/mcp_${sha.slice(0, 32)}.png`,
      format: "png",
      bytes: 1234,
      width: overrides.width || 1080,
      height: overrides.height || 1080,
      source: "upload-url",
      status: "active",
    });
    const { post } = await social.createSocialDraft(
      {
        mediaId: String(media._id),
        platforms: ["instagram"],
        title: "Softener and sand filter together",
        caption: CAPTION,
        altText: "A softener next to a sand filter",
      },
      SOCIAL,
    );
    return post;
  };
  const raw = (postId) => store.findSocialPost(postId);
  const approve = (postId) =>
    social.reviewSocialPost(
      { postId, decision: "approved", note: "ok" },
      STAFF,
    );
  // A rendered, approved Reel ready to publish.
  const readyReel = async (config = { audioMode: "none" }) => {
    const post = await newPost();
    await reels.saveReel({ postId: post.postId, config }, STAFF);
    await reels.renderNext();
    await approve(post.postId);
    return post.postId;
  };
  return {
    clock,
    store,
    graph,
    social,
    instagramTools,
    reels,
    scheduler,
    renderer,
    renders,
    state,
    newPost,
    raw,
    approve,
    readyReel,
    config,
  };
};

// --- encoding profiles --------------------------------------------------------

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
const baseConfig = (overrides = {}) =>
  normalizeReelConfig({ durationSec: 10, ...overrides }, null);

test("Profiles: capped bitrate, closed 2 s GOP, AAC-LC 128 kb/s, no edit lists", () => {
  const args = buildRenderArgs({
    config: baseConfig(),
    profile: "standard",
    stillPath: "/s.jpg",
    audioPath: null,
    outPath: "/o.mp4",
  });
  assert.equal(argAfter(args, "-maxrate"), "6000k");
  assert.equal(argAfter(args, "-bufsize"), "12000k");
  assert.equal(argAfter(args, "-profile:v"), "high");
  assert.equal(argAfter(args, "-g"), "60");
  assert.equal(argAfter(args, "-keyint_min"), "60");
  assert.equal(argAfter(args, "-sc_threshold"), "0");
  assert.equal(argAfter(args, "-flags"), "+cgop");
  assert.equal(argAfter(args, "-b:a"), "128k");
  assert.equal(argAfter(args, "-profile:a"), "aac_low");
  assert.equal(argAfter(args, "-ar"), "48000");
  assert.equal(argAfter(args, "-use_editlist"), "0");
  assert.equal(argAfter(args, "-movflags"), "+faststart");
  // Silent AAC track (default): a silent stereo source is mapped.
  assert.ok(args.some((a) => a.startsWith("anullsrc=")));
  assert.ok(args.includes("[a]"));

  const compat = buildRenderArgs({
    config: baseConfig(),
    profile: "compatibility",
    stillPath: "/s.jpg",
    audioPath: null,
    outPath: "/o.mp4",
  });
  assert.equal(argAfter(compat, "-maxrate"), "3000k");
  assert.equal(argAfter(compat, "-profile:v"), "main");

  const fallback = buildRenderArgs({
    config: baseConfig(),
    profile: "fallback",
    stillPath: "/s.jpg",
    audioPath: null,
    outPath: "/o.mp4",
  });
  assert.ok(argAfter(fallback, "-filter_complex").includes("scale=720:1280"));
  assert.equal(argAfter(fallback, "-maxrate"), "2000k");
});

test("Video-only silent Reel: no audio input, no audio map, -an", () => {
  const args = buildRenderArgs({
    config: baseConfig({ silentTrack: "none" }),
    profile: "standard",
    stillPath: "/s.jpg",
    audioPath: null,
    outPath: "/o.mp4",
  });
  assert.ok(args.includes("-an"));
  assert.ok(!args.includes("[a]"));
  assert.ok(!args.some((a) => String(a).startsWith("anullsrc")));
  assert.ok(!argAfter(args, "-filter_complex").includes("[1:a]"));
});

test("Reel config: silentTrack is part of the hash; audio modes of older records", () => {
  const aac = baseConfig();
  const none = baseConfig({ silentTrack: "none" });
  assert.equal(aac.silentTrack, "aac");
  assert.notEqual(
    reelConfigHash(aac, { imageSha: "x" }),
    reelConfigHash(none, { imageSha: "x" }),
  );
  assert.throws(() => baseConfig({ silentTrack: "mute" }), /silentTrack/);
  assert.equal(audioModeOf({ autoAudio: true }), "automatic");
  assert.equal(audioModeOf({ config: { audio: { audioId: "a" } } }), "manual");
  assert.equal(audioModeOf({ config: { audio: null } }), "none");
  assert.equal(audioModeOf({ audioMode: "none", autoAudio: true }), "none");
});

// --- FFprobe / MP4 checks ----------------------------------------------------

const box = (type, ...children) => {
  const body = Buffer.concat(children);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const goodProbe = (overrides = {}) => ({
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "10.0" },
  streams: [
    {
      codec_type: "video",
      codec_name: "h264",
      profile: "High",
      level: 41,
      width: 1080,
      height: 1920,
      pix_fmt: "yuv420p",
      avg_frame_rate: "30/1",
      r_frame_rate: "30/1",
      sample_aspect_ratio: "1:1",
      field_order: "progressive",
      bit_rate: "1800000",
      duration: "10.000",
      ...overrides.video,
    },
    ...(overrides.noAudio
      ? []
      : [
          {
            codec_type: "audio",
            codec_name: "aac",
            profile: "LC",
            sample_rate: "48000",
            channels: 2,
            bit_rate: "128000",
            duration: "10.000",
            ...overrides.audio,
          },
        ]),
  ],
});
const fastStart = box("moov", box("trak")); /* no edts */
const goodBuffer = Buffer.concat([fastStart, box("mdat", Buffer.alloc(4))]);

test("FFprobe check: a compliant Reel passes; keyframes and summary are reported", () => {
  const { problems, summary } = checkReelProbe(goodProbe(), {
    durationSec: 10,
    bytes: 2_000_000,
    buffer: goodBuffer,
    profile: "standard",
    keyframes: [0, 2, 4, 6, 8],
  });
  assert.deepEqual(problems, []);
  assert.equal(summary.maxKeyframeGapSec, 2);
  assert.equal(summary.videoProfile, "High");
  assert.equal(summary.videoLevel, 4.1);
  assert.equal(summary.audioBitRate, 128000);
  assert.equal(summary.editList, false);
  assert.equal(summary.hasAudio, true);
});

test("FFprobe check: each Meta rule is enforced", () => {
  const check = (probe, extra = {}) =>
    checkReelProbe(probe, {
      durationSec: 10,
      bytes: 2_000_000,
      buffer: goodBuffer,
      profile: "standard",
      keyframes: [0, 2, 4, 6, 8],
      ...extra,
    }).problems.join(" | ");
  assert.match(
    check(goodProbe({ video: { r_frame_rate: "60/1" } })),
    /variable/,
  );
  assert.match(
    check(goodProbe({ video: { sample_aspect_ratio: "4:3" } })),
    /not square/,
  );
  assert.match(
    check(goodProbe({ video: { side_data_list: [{ rotation: 90 }] } })),
    /rotation/,
  );
  assert.match(check(goodProbe({ video: { profile: "Main" } })), /profile/);
  assert.match(check(goodProbe({ video: { level: 51 } })), /level/);
  assert.match(check(goodProbe({ video: { bit_rate: "9000000" } })), /bitrate/);
  assert.match(check(goodProbe({ video: { pix_fmt: "yuv444p" } })), /4:2:0/);
  assert.match(
    check(goodProbe({ audio: { bit_rate: "160000" } })),
    /Audio bitrate 160/,
  );
  assert.match(check(goodProbe({ audio: { channels: 6 } })), /channels/);
  assert.match(check(goodProbe({ audio: { profile: "HE-AAC" } })), /not LC/);
  assert.match(check(goodProbe({ audio: { duration: "8.0" } })), /differ/);
  assert.match(check(goodProbe(), { keyframes: [0, 6] }), /apart/);
  assert.match(check(goodProbe(), { keyframes: [0.5, 2] }), /keyframe/);
  assert.match(
    check(goodProbe(), {
      buffer: Buffer.concat([
        box("moov", box("trak", box("edts", box("elst")))),
        box("mdat"),
      ]),
    }),
    /edit list/,
  );
  assert.match(
    check(goodProbe({ video: { width: 720, height: 1280 } })),
    /not 1080x1920/,
  );
  // The fallback profile expects 720x1280 and Main.
  assert.equal(
    check(
      goodProbe({
        video: { width: 720, height: 1280, profile: "Main", level: 31 },
      }),
      { profile: "fallback" },
    ),
    "",
  );
});

test("FFprobe check: no audio stream is fine for a video-only Reel only", () => {
  const options = {
    durationSec: 10,
    bytes: 2_000_000,
    buffer: goodBuffer,
    profile: "standard",
  };
  assert.deepEqual(
    checkReelProbe(goodProbe({ noAudio: true }), {
      ...options,
      expectAudio: false,
    }).problems,
    [],
  );
  assert.ok(
    checkReelProbe(goodProbe({ noAudio: true }), {
      ...options,
      expectAudio: true,
    }).problems.includes("No audio stream"),
  );
});

test("MP4 boxes: fast start and nested edit lists are found", () => {
  assert.equal(moovBeforeMdat(goodBuffer), true);
  assert.equal(
    moovBeforeMdat(Buffer.concat([box("mdat"), box("moov")])),
    false,
  );
  assert.equal(hasEditList(goodBuffer), false);
  assert.equal(
    hasEditList(box("moov", box("trak", box("edts", box("elst"))))),
    true,
  );
  assert.deepEqual(
    parseKeyframes({
      packets: [
        { pts_time: "0.000", flags: "K__" },
        { pts_time: "0.033", flags: "___" },
        { pts_time: "2.000", flags: "K__" },
      ],
    }),
    [0, 2],
  );
  // Real x264 output: B-frames and no edit list put the first frame at the
  // composition delay (2 frames at 30 fps), in decode order. Still a video
  // that starts on a keyframe.
  assert.deepEqual(
    parseKeyframes({
      packets: [
        { pts_time: "0.066667", flags: "K__" },
        { pts_time: "0.200000", flags: "___" },
        { pts_time: "0.100000", flags: "___" },
        { pts_time: "2.066667", flags: "K__" },
      ],
    }),
    [0, 2],
  );
  // First frame not a keyframe: the first keyframe is later than 0.
  assert.deepEqual(
    parseKeyframes({
      packets: [
        { pts_time: "0.066667", flags: "___" },
        { pts_time: "1.066667", flags: "K__" },
      ],
    }),
    [1],
  );
  assert.equal(ENCODING_PROFILES.fallback.width, 720);
});

// --- audio modes --------------------------------------------------------------

test("Automatic audio with no fitting track renders a silent Reel (never waits, never a picture)", async () => {
  const t = setup();
  const post = await t.newPost();
  const { post: saved } = await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "automatic" } },
    STAFF,
  );
  assert.equal(saved.format, "reel");
  assert.equal(saved.reel.render.status, "queued");
  assert.equal(saved.reel.audioMode, "automatic");
  assert.equal(saved.reel.audioNote, NO_TRACK_NOTE);
  assert.equal(saved.reel.config.audio, null);
  assert.equal(saved.reel.config.silentTrack, "aac");
  assert.equal(saved.reel.render.profile, "standard");
  assert.equal((await t.reels.renderNext()).rendered, 1);
  const rendered = await t.raw(post.postId);
  assert.equal(rendered.reel.render.status, "ready");
  assert.equal(rendered.reel.render.validation.ok, true);
  assert.equal(rendered.reel.render.video.profile, "standard");
});

test("Automatic audio uses a licensed track when one fits", async () => {
  const t = setup({ library: [AUDIO] });
  const post = await t.newPost();
  const { post: saved } = await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "automatic" } },
    STAFF,
  );
  assert.equal(saved.reel.config.audio.audioId, AUDIO._id);
  assert.equal(saved.reel.audioNote, null);
});

test("No-audio and manual modes; settings pick the silent track and profile", async () => {
  const t = setup({
    settings: { silentTrack: "none", profile: "compatibility" },
  });
  const post = await t.newPost();
  const { post: silent } = await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "none" } },
    STAFF,
  );
  assert.equal(silent.reel.audioMode, "none");
  assert.equal(silent.reel.config.silentTrack, "none");
  assert.equal(silent.reel.render.profile, "compatibility");
  await t.reels.renderNext();
  assert.equal(t.renders[0].profile, "compatibility");

  const other = await t.newPost();
  await rejects(
    t.reels.saveReel(
      { postId: other.postId, config: { audioMode: "manual" } },
      STAFF,
    ),
    "VALIDATION_FAILED",
  );
  const { post: manual } = await t.reels.saveReel(
    {
      postId: other.postId,
      config: {
        audioMode: "manual",
        audio: { audioId: AUDIO._id, startSec: 0, endSec: 10 },
      },
    },
    STAFF,
  );
  assert.equal(manual.reel.audioMode, "manual");
  assert.equal(manual.reel.config.audio.audioId, AUDIO._id);
});

test("Silent Reels switched off: 'No audio' is refused and automatic waits for a track", async () => {
  const t = setup({ settings: { allowSilentPublish: false } });
  const post = await t.newPost();
  await rejects(
    t.reels.saveReel(
      { postId: post.postId, config: { audioMode: "none" } },
      STAFF,
    ),
    "SILENT_REELS_OFF",
  );
  const { post: waiting } = await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "automatic" } },
    STAFF,
  );
  assert.equal(waiting.reel.render.status, "waiting_audio");
});

test("Recovery: a Reel stuck waiting for audio is queued silent once silent Reels are on", async () => {
  const t = setup({ settings: { allowSilentPublish: false } });
  const post = await t.newPost();
  await t.reels.saveReel(
    { postId: post.postId, config: { autoAudio: true } },
    STAFF,
  );
  assert.equal((await t.raw(post.postId)).reel.render.status, "waiting_audio");
  // The deploy switches silent Reels on (the new default).
  t.state.settings.social.reels.allowSilentPublish = true;
  assert.deepEqual(await t.reels.resumeWaitingForAudio(), { resumed: 1 });
  const queued = await t.raw(post.postId);
  assert.equal(queued.reel.render.status, "queued");
  assert.equal(queued.reel.audioNote, NO_TRACK_NOTE);
  assert.equal(queued.status, "draft", "approval is still needed");
  assert.equal((await t.reels.renderNext()).rendered, 1);
});

// --- render recovery ------------------------------------------------------------

test("Render retries back off; a render abandoned on its last attempt becomes failed and can be rendered again", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "none" } },
    STAFF,
  );
  t.renderer.fail = Object.assign(new Error("slow"), {
    code: "RENDER_TIMEOUT",
  });
  const first = await t.reels.renderNext();
  assert.equal(first.retry, true);
  const queued = await t.raw(post.postId);
  assert.equal(queued.reel.render.status, "queued");
  assert.ok(queued.reel.render.nextAttemptAt > t.clock.now());
  assert.equal(queued.reel.render.error.step, "rendering");
  assert.equal(queued.reel.render.error.retryable, true);
  assert.deepEqual(await t.reels.renderNext(), { rendered: 0 }, "backoff");
  t.clock.advance(2 * 60000);
  t.renderer.fail = null;

  // Simulate a crash during the last attempt: rendering, lease expired.
  await t.store.updateSocialPost(
    post.postId,
    {},
    {
      $set: {
        "reel.render.status": "rendering",
        "reel.render.attempts": 3,
        "reel.render.lockedUntil": new Date(t.clock.now().getTime() - 1000),
      },
    },
  );
  assert.deepEqual(
    await t.reels.renderNext(),
    { rendered: 0 },
    "not claimable",
  );
  assert.deepEqual(await t.reels.recoverAbandonedRenders(), { failed: 1 });
  const failed = await t.raw(post.postId);
  assert.equal(failed.reel.render.status, "failed");
  assert.equal(failed.reel.render.error.code, "RENDER_INTERRUPTED");
  await t.reels.rerender({ postId: post.postId }, STAFF);
  assert.equal((await t.reels.renderNext()).rendered, 1);
});

test("A failed video check is stored with its problems", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "none" } },
    STAFF,
  );
  t.renderer.fail = Object.assign(new Error("checks"), {
    code: "RENDER_INVALID",
    details: {
      problems: ["Video has an edit list"],
      summary: { profile: "standard" },
    },
  });
  await t.reels.renderNext();
  const failed = await t.raw(post.postId);
  assert.equal(failed.reel.render.status, "failed");
  assert.equal(failed.reel.render.validation.ok, false);
  assert.deepEqual(failed.reel.render.validation.problems, [
    "Video has an edit list",
  ]);
});

// --- approval checks and scheduler blockers ------------------------------------

test("A Reel from a picture of any shape can be approved; the scheduler follows the silent setting", async () => {
  const t = setup();
  const post = await t.newPost();
  // A 2:3 picture (e.g. a portrait photo): not a feed shape, fine for a Reel.
  await t.store.updateSocialPost(
    post.postId,
    {},
    { $set: { "media.width": 1024, "media.height": 1536 } },
  );
  await t.reels.saveReel(
    { postId: post.postId, config: { audioMode: "none" } },
    STAFF,
  );
  await t.reels.renderNext();
  const { post: approved } = await t.approve(post.postId);
  assert.equal(approved.status, "approved");
  // Silent Reel + default settings: Publish now is accepted (was
  // AUDIO_REQUIRED before M1 even when the CRM showed no blocker).
  const raw = await t.raw(post.postId);
  const { post: queued } = await t.scheduler.schedule(
    { postId: post.postId, expectedRevision: approved.revision, at: null },
    STAFF,
  );
  assert.equal(queued.publishSchedule.state, "scheduled");
  assert.equal(t.social.view(queued).publishState, "queued");
  // With silent Reels switched off it is refused.
  t.state.settings.social.reels.allowSilentPublish = false;
  const blockers = await t.scheduler.blockersOf(raw);
  assert.ok(blockers.some((b) => b.code === "AUDIO_REQUIRED"));
});

// --- publishing -----------------------------------------------------------------

test("Reel publish: share_to_feed follows the setting; campaign gets the Instagram media id", async () => {
  const t = setup({ settings: { shareToFeed: false } });
  const postId = await t.readyReel();
  const steps = [];
  const ctx = { ...STAFF, onStep: (s) => steps.push(s) };
  const result = await t.social.publishSocialPost({ postId }, ctx);
  assert.equal(result.post.status, "published");
  assert.equal(t.graph.lastShareToFeed, false);
  const raw = await t.raw(postId);
  assert.ok(raw.publishing.instagram.externalId);
  assert.equal(raw.publishing.owner, null);
  assert.equal(t.social.view(raw).publishState, "verified");
});

test("Fresh attempt: a confirmed refusal (expired token) is retried with new keys, not replayed", async () => {
  const t = setup();
  const postId = await t.readyReel();
  t.graph.failCreate = new GraphError(
    "INSTAGRAM_TOKEN_INVALID",
    "The Instagram access token is invalid or expired",
    {
      status: 401,
      graphCode: 190,
      graph: {
        error_subcode: 463,
        fbtrace_id: "AbCdEf123",
        type: "OAuthException",
      },
    },
  );
  await rejects(
    t.social.publishSocialPost({ postId }, STAFF),
    "INSTAGRAM_TOKEN_INVALID",
  );
  let raw = await t.raw(postId);
  assert.equal(raw.status, "approved");
  assert.equal(raw.publishing.instagram.status, "failed");
  assert.equal(raw.publishing.instagram.outcome, "failed");
  const error = raw.publishing.instagram.lastError;
  assert.equal(error.retryable, false);
  assert.equal(error.graphCode, 190);
  assert.equal(error.graphSubcode, 463);
  assert.equal(error.fbtraceId, "AbCdEf123");
  assert.equal(error.httpStatus, 401);
  assert.equal(t.social.view(raw).publishState, "failed");
  // The token is fixed. Without a fresh attempt the stored error would be
  // replayed; the next publish uses attempt 1 and reaches Meta.
  t.graph.failCreate = null;
  const result = await t.social.publishSocialPost({ postId }, STAFF);
  assert.equal(result.post.status, "published");
  raw = await t.raw(postId);
  assert.equal(raw.publishing.instagram.attempt, 1);
  assert.equal(t.graph.calls.publishContainer, 1);
});

test("Uncertain outcome: no fresh attempt; the retry reconciles and never posts twice", async () => {
  const t = setup();
  const postId = await t.readyReel();
  t.graph.failPublish = "timeout-after-publish";
  t.graph.recentMedia = async () => []; // can't match it yet
  await assert.rejects(t.social.publishSocialPost({ postId }, STAFF));
  let raw = await t.raw(postId);
  assert.equal(raw.publishing.instagram.outcome, "uncertain");
  assert.equal(t.social.view(raw).publishState, "uncertain");
  assert.equal(t.graph.calls.publishContainer, 1);
  // Meta shows it now; the retry (same attempt) reconciles it.
  t.graph.failPublish = null;
  t.graph.recentMedia = async () => [...t.graph.media.values()];
  t.clock.advance(60000);
  const result = await t.social.publishSocialPost({ postId }, STAFF);
  assert.equal(result.post.status, "published");
  raw = await t.raw(postId);
  assert.equal(raw.publishing.instagram.attempt, 0);
  assert.equal(t.graph.calls.publishContainer, 1, "never published twice");
});

test("Lease ownership: a stale worker's outcome is ignored and a second publisher is refused", async () => {
  const t = setup();
  const postId = await t.readyReel();
  // Another worker holds the post right now.
  await t.store.updateSocialPost(
    postId,
    {},
    {
      $set: {
        status: "publishing",
        "publishing.owner": "other-worker",
        "publishing.lockedUntil": new Date(t.clock.now().getTime() + 60000),
      },
    },
  );
  await rejects(
    t.social.publishSocialPost({ postId }, STAFF),
    "PUBLISH_IN_PROGRESS",
  );
  // Its lease expires; this call takes over with its own owner and the
  // stale owner can't write its failure over the result.
  t.clock.advance(120000);
  const result = await t.social.publishSocialPost({ postId }, STAFF);
  assert.equal(result.post.status, "published");
  const stale = await t.store.updateSocialPost(
    postId,
    { status: "publishing", "publishing.owner": "other-worker" },
    { $set: { status: "approved" } },
  );
  assert.equal(stale, null);
  assert.equal((await t.raw(postId)).status, "published");
});

test("Asset lock owner: a worker whose asset lock was taken over never reaches media_publish", async () => {
  const t = setup();
  const postId = await t.readyReel();
  // While this publish polls the container, another operation takes the
  // asset lock (as if this worker's lock had expired).
  const original = t.graph.getContainer;
  t.graph.getContainer = async (id) => {
    const answer = await original(id);
    const asset = t.store.assets?.[0];
    if (asset) asset.publishLockOwner = "op_other";
    return answer;
  };
  await rejects(
    t.social.publishSocialPost({ postId }, STAFF),
    "PUBLISH_IN_PROGRESS",
  );
  assert.equal(t.graph.calls.publishContainer, 0);
  t.graph.getContainer = original;
});

test("Recovery: a direct publish abandoned by a restart is reconciled, never re-posted", async () => {
  const t = setup();
  // 1) Never reached Meta: back to approved, nothing posted.
  const first = await t.readyReel();
  await t.store.updateSocialPost(
    first,
    {},
    {
      $set: {
        status: "publishing",
        "publishing.owner": "dead",
        "publishing.lockedUntil": new Date(t.clock.now().getTime() - 1000),
        "publishing.instagram": { status: "pending", step: "preparing" },
      },
    },
  );
  assert.equal((await t.store.findStalePublishing(t.clock.now(), 5)).length, 1);
  assert.deepEqual(await t.social.recoverStalePublish(first), {
    state: "not_published",
  });
  const back = await t.raw(first);
  assert.equal(back.status, "approved");
  assert.equal(back.publishing.instagram.outcome, "not_sent");
  assert.equal(t.graph.calls.publishContainer, 0);

  // 2) Posted, then the server died before recording it: marked published.
  const second = await t.readyReel();
  await t.social.publishSocialPost({ postId: second }, STAFF);
  await t.store.updateSocialPost(
    second,
    {},
    {
      $set: {
        status: "publishing",
        "publishing.lockedUntil": new Date(t.clock.now().getTime() - 1000),
      },
    },
  );
  const before = t.graph.calls.publishContainer;
  assert.deepEqual(await t.social.recoverStalePublish(second), {
    state: "published",
  });
  assert.equal((await t.raw(second)).status, "published");
  assert.equal(t.graph.calls.publishContainer, before);
});

test("Scheduler: a container Meta couldn't process isn't resent automatically", async () => {
  const t = setup();
  const postId = await t.readyReel();
  const view = t.social.view(await t.raw(postId));
  await t.scheduler.schedule(
    { postId, expectedRevision: view.revision, at: null },
    STAFF,
  );
  t.graph.containerStates.push("ERROR");
  const summary = await t.scheduler.publishDue();
  assert.equal(summary.failed, 1);
  assert.equal(summary.retrying, 0);
  const raw = await t.raw(postId);
  assert.equal(raw.publishSchedule.state, "failed");
  assert.equal(raw.publishSchedule.lastError.code, "CONTAINER_FAILED");
  assert.match(raw.publishSchedule.lastError.message, /video/);
  assert.equal(raw.publishSchedule.lastError.retryable, false);
  assert.equal(t.graph.calls.createContainer, 1);
});

// --- Story verification -----------------------------------------------------------

test("Story: never verified without Instagram confirming the media", async () => {
  const clock = createClock("2026-12-14T04:00:00.000Z");
  const store = createMemoryStore(clock);
  const graph = {
    createContainer: async () => "c1",
    getContainer: async () => ({ status_code: "FINISHED" }),
    publishContainer: async () => "m1",
    getMedia: async () => {
      throw new GraphError("META_UNAVAILABLE", "down", { transient: true });
    },
    recentStories: async () => [],
  };
  const stories = createStoryPublisher({
    store,
    graph,
    clock: clock.now,
    sleep: async () => {},
    log: { log: () => {}, error: () => {} },
  });
  const post = await store.createSocialPost({
    platforms: ["instagram"],
    title: "t",
    caption: "c",
    status: "published",
    contentKey: "k",
    format: "image",
    media: {
      imageUrl: "https://res.cloudinary.com/x.jpg",
      sha256: "e".repeat(64),
    },
    history: [],
  });
  const postId = String(post._id);
  await stories.queue(postId, { enabled: true });
  const summary = await stories.publishDue();
  assert.equal(summary.verified, 0);
  assert.equal(summary.retrying, 1);
  let raw = await store.findSocialPost(postId);
  assert.equal(raw.story.state, "pending");
  assert.equal(raw.story.mediaId, "m1");
  assert.equal(raw.story.lastError.code, "STORY_UNVERIFIED");
  // Confirmed later: verified, without posting again.
  let published = 0;
  graph.publishContainer = async () => {
    published += 1;
    return "m2";
  };
  graph.getMedia = async (id) => ({ id, timestamp: clock.now().toISOString() });
  clock.advance(10 * 60000);
  await stories.publishDue();
  raw = await store.findSocialPost(postId);
  assert.equal(raw.story.state, "verified");
  assert.equal(raw.story.mediaId, "m1");
  assert.equal(published, 0);
});

// --- error records and states -----------------------------------------------------

test("Error records: tokens are redacted, Meta details kept, outcomes classified", () => {
  assert.equal(
    sanitizeText("bad access_token=EAAB123456789012345678901234 here"),
    "bad [redacted] here",
  );
  assert.equal(sanitizeText("Bearer abc.def"), "[redacted]");
  const record = errorRecord(
    Object.assign(new Error("Instagram could not process the video (ERROR)"), {
      code: "CONTAINER_FAILED",
      retryable: false,
      details: { status: "Error: code 2207026", metaErrorCode: 2207026 },
    }),
    { step: "processing" },
  );
  assert.equal(record.metaErrorCode, 2207026);
  assert.equal(record.containerStatus, "Error: code 2207026");
  assert.equal(record.step, "processing");
  assert.equal(publishOutcomeOf("PUBLISH_UNCERTAIN"), "uncertain");
  assert.equal(publishOutcomeOf("META_REQUEST_REJECTED"), "failed");
  assert.equal(publishOutcomeOf("CONTAINER_FAILED"), "failed");
  assert.equal(publishOutcomeOf("REEL_NOT_READY"), "not_sent");
});

test("Publish states: queued vs scheduled vs rendering vs processing", () => {
  assert.equal(
    publishStateOf({ publishSchedule: { state: "scheduled", mode: "now" } }),
    "queued",
  );
  assert.equal(
    publishStateOf({ publishSchedule: { state: "scheduled", mode: "later" } }),
    "scheduled",
  );
  assert.equal(
    publishStateOf({
      format: "reel",
      reel: { render: { status: "rendering" } },
    }),
    "rendering",
  );
  assert.equal(
    publishStateOf({
      status: "publishing",
      publishing: { instagram: { step: "processing" } },
    }),
    "processing",
  );
  assert.equal(publishStateOf({ status: "draft" }), null);
});
