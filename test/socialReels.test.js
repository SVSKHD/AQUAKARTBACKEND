import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { createInstagramTools } from "../src/services/mcp/instagramTools.js";
import { createSocialTools } from "../src/services/mcp/socialTools.js";
import { GraphError } from "../src/services/mcp/instagramGraph.js";
import {
  DEFAULT_DURATION,
  normalizeReelConfig,
  reelConfigHash,
} from "../src/social/reels/settings.js";
import {
  buildRenderArgs,
  checkAudioProbe,
  checkReelProbe,
  moovBeforeMdat,
  runProcess,
} from "../src/social/reels/ffmpeg.js";
import { composeStill } from "../src/social/reels/renderer.js";
import { createReelService } from "../src/social/reels/reels.js";
import { createSlideEditor } from "../src/social/reels/slideEditor.js";
import { createPublishScheduler } from "../src/social/publishSchedule.js";
import { publishBlockers } from "../src/social/views.js";
import sharp from "sharp";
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

// Instagram Reels (render settings, FFmpeg arguments and checks, the render
// queue) and explicit scheduled publishing, against the real social and
// Instagram tools with fake Meta/Cloudinary/MongoDB. No FFmpeg is run here.

const AUDIO = {
  _id: "64c000000000000000000001",
  title: "Calm water",
  durationSec: 42,
  format: "mp3",
  sha256: "a".repeat(64),
  url: "https://res.cloudinary.com/demo/video/upload/aquakart/social-audio/aud_x.mp3",
  status: "active",
};
const STAFF = ctxFor([], {
  clientId: "crm",
  adminUserId: "64b0000000000000000000aa",
});
const SOCIAL = ctxFor(["social:read", "social:write", "blog:upload"]);
const CAPTION =
  "Soft water, happy skin. Ask us about softeners for your home. #Aquakart #SoftWater";

const mp4Like = (seed) =>
  Buffer.concat([
    Buffer.from([0, 0, 0, 16]),
    Buffer.from("ftypisom"),
    Buffer.alloc(4),
    Buffer.from([0, 0, 0, 8]),
    Buffer.from("moov"),
    Buffer.from([0, 0, 0, 12]),
    Buffer.from("mdat"),
    Buffer.from(seed.slice(0, 4).padEnd(4, "x")),
  ]);

const setup = () => {
  const clock = createClock("2026-12-10T04:00:00.000Z");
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
  const storage = {
    uploads: [],
    destroyed: [],
    uploadVideo: async (buffer, { publicId }) => {
      storage.uploads.push(publicId);
      return {
        publicId,
        url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp4`,
        bytes: buffer.length,
      };
    },
    destroyVideo: async (publicId) => {
      storage.destroyed.push(publicId);
      return { result: "ok" };
    },
  };
  const renderer = {
    fail: null,
    render: async ({ config: c, comment }) => {
      renders.push({ config: c, comment });
      if (renderer.fail) throw renderer.fail;
      return {
        buffer: mp4Like(comment),
        summary: {
          durationSec: c.durationSec,
          width: 1080,
          height: 1920,
          fps: 30,
          videoCodec: "h264",
          audioCodec: "aac",
          audioSampleRate: 48000,
        },
      };
    },
  };
  const audioLibrary = {
    load: async (id) => {
      if (id !== AUDIO._id)
        throw Object.assign(new Error("no"), { code: "AUDIO_NOT_FOUND" });
      return AUDIO;
    },
  };
  const kicks = { render: 0, publish: 0 };
  const reels = createReelService({
    store,
    audioLibrary,
    renderer,
    storage,
    fetchImage: async () => pngOf(1080, 1080, "img"),
    fetchAudio: async () => Buffer.from("ID3audio"),
    kickRender: async () => {
      kicks.render += 1;
    },
    clock: clock.now,
    log,
  });
  const notices = [];
  const scheduler = createPublishScheduler({
    store,
    socialTools: social,
    config,
    kickPublish: async () => {
      kicks.publish += 1;
    },
    notify: async (notice) => notices.push(notice),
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
      width: 1080,
      height: 1080,
      source: "upload-url",
      status: "active",
    });
    const { post } = await social.createSocialDraft(
      {
        mediaId: String(media._id),
        platforms: ["instagram"],
        title: "Soft water at home",
        caption: CAPTION,
        altText: "A family in a bright kitchen",
        ...overrides,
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
  return {
    clock,
    store,
    graph,
    social,
    reels,
    scheduler,
    storage,
    renderer,
    renders,
    kicks,
    notices,
    newPost,
    raw,
    approve,
    config,
  };
};

const rejects = (promise, code) =>
  assert.rejects(
    promise,
    (error) =>
      error.code === code ||
      assert.fail(`expected ${code}, got ${error.code}: ${error.message}`),
  );

const reelConfig = (overrides = {}) => ({
  durationSec: 15,
  effect: "zoom_in",
  background: "blur",
  audio: {
    audioId: AUDIO._id,
    startSec: 4,
    endSec: 24,
    volume: 0.8,
    loop: false,
    fadeInSec: 0.5,
    fadeOutSec: 2,
  },
  ...overrides,
});

// --- settings ---------------------------------------------------------------

test("Reel settings: defaults, limits, and every render parameter changes the hash", () => {
  const plain = normalizeReelConfig({});
  assert.equal(plain.durationSec, DEFAULT_DURATION);
  assert.equal(plain.durationSec, 10);
  assert.equal(plain.effect, "none");
  assert.equal(plain.fadeVideo, false);
  assert.equal(plain.background, "blur");
  assert.equal(plain.audio, null);
  assert.throws(() => normalizeReelConfig({ durationSec: 2 }), /durationSec/);
  assert.throws(() => normalizeReelConfig({ effect: "spin" }), /effect/);
  assert.throws(
    () => normalizeReelConfig({ audio: { audioId: "x" } }, null),
    (error) => error.code === "AUDIO_NOT_FOUND",
  );
  assert.throws(
    () => normalizeReelConfig({ audio: { startSec: 10, endSec: 10.2 } }, AUDIO),
    /at least 0.5 seconds/,
  );
  assert.throws(
    () => normalizeReelConfig({ audio: { endSec: 99 } }, AUDIO),
    /audio.endSec/,
  );
  const base = normalizeReelConfig(reelConfig(), AUDIO);
  const ids = { imageSha: "i".repeat(64), audioSha: AUDIO.sha256 };
  const hash = reelConfigHash(base, ids);
  assert.equal(
    reelConfigHash(normalizeReelConfig(reelConfig(), AUDIO), ids),
    hash,
  );
  const variants = [
    { durationSec: 20 },
    { effect: "none" },
    { background: "dark" },
    { fadeVideo: true },
    { audio: { ...reelConfig().audio, volume: 1 } },
    { audio: { ...reelConfig().audio, startSec: 5 } },
    { audio: { ...reelConfig().audio, endSec: 30 } },
    { audio: { ...reelConfig().audio, loop: true } },
    { audio: { ...reelConfig().audio, fadeInSec: 0 } },
    { audio: { ...reelConfig().audio, fadeOutSec: 0 } },
    { audio: null },
  ];
  for (const change of variants)
    assert.notEqual(
      reelConfigHash(normalizeReelConfig(reelConfig(change), AUDIO), ids),
      hash,
      JSON.stringify(change),
    );
  assert.notEqual(
    reelConfigHash(base, { ...ids, imageSha: "j".repeat(64) }),
    hash,
  );
});

// --- ffmpeg ----------------------------------------------------------------------

test("FFmpeg arguments: 1080x1920 30 fps H.264/AAC 48 kHz fast-start MP4, trim, loop, fades", () => {
  const config = normalizeReelConfig(reelConfig(), AUDIO);
  const args = buildRenderArgs({
    config,
    stillPath: "/tmp/x/still.jpg",
    audioPath: "/tmp/x/audio.mp3",
    outPath: "/tmp/x/reel.mp4",
    comment: "aquakart-reel:p:h",
  });
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after("-c:v"), "libx264");
  assert.equal(after("-pix_fmt"), "yuv420p");
  assert.equal(after("-r"), "30");
  assert.equal(after("-c:a"), "aac");
  assert.equal(after("-ar"), "48000");
  assert.equal(after("-movflags"), "+faststart");
  assert.equal(after("-t"), "15.000");
  assert.equal(args.at(-1), "/tmp/x/reel.mp4");
  const graph = after("-filter_complex");
  assert.match(graph, /zoompan=z='1\+0\.08\*on\/449'/);
  assert.match(graph, /s=1080x1920:fps=30/);
  assert.match(graph, /atrim=start=4\.000:end=24\.000/);
  assert.match(graph, /volume=0\.8/);
  assert.match(graph, /afade=t=in:st=0:d=0\.500/);
  assert.match(graph, /afade=t=out:st=13\.000:d=2\.000/); // fades at the video's end
  assert.match(graph, /apad,atrim=end=15\.000/);
  assert.doesNotMatch(graph, /aloop/);

  const looped = normalizeReelConfig(
    reelConfig({
      durationSec: 30,
      effect: "none",
      audio: { ...reelConfig().audio, endSec: 10, loop: true },
    }),
    AUDIO,
  );
  const loopGraph = buildRenderArgs({
    config: looped,
    stillPath: "s",
    audioPath: "a",
    outPath: "o",
  })[
    buildRenderArgs({
      config: looped,
      stillPath: "s",
      audioPath: "a",
      outPath: "o",
    }).indexOf("-filter_complex") + 1
  ];
  assert.match(loopGraph, /aloop=loop=-1:size=288000/); // 6 s at 48 kHz
  assert.match(loopGraph, /scale=1080:1920,fps=30/);
  assert.doesNotMatch(loopGraph, /zoompan/);

  const silent = buildRenderArgs({
    config: normalizeReelConfig({ effect: "zoom_out" }),
    stillPath: "s",
    audioPath: null,
    outPath: "o",
  });
  assert.ok(
    silent.includes("anullsrc=channel_layout=stereo:sample_rate=48000"),
  );
  assert.match(
    silent[silent.indexOf("-filter_complex") + 1],
    /zoompan=z='1\.08-0\.08\*on/,
  );
});

test("FFmpeg runs without a shell; a missing binary is a clear error", async () => {
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit("data", "{}");
      child.emit("close", 0);
    });
    return child;
  };
  await runProcess("ffprobe", ["-v", "error", "file; rm -rf /"], {
    spawnImpl: fakeSpawn,
  });
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].args, ["-v", "error", "file; rm -rf /"]);

  const missing = () => {
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() =>
      child.emit(
        "error",
        Object.assign(new Error("spawn"), { code: "ENOENT" }),
      ),
    );
    return child;
  };
  await rejects(
    runProcess("ffmpeg", [], { spawnImpl: missing }),
    "FFMPEG_MISSING",
  );

  const failing = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stderr.emit("data", "Invalid argument\n");
      child.emit("close", 1);
    });
    return child;
  };
  await rejects(
    runProcess("ffmpeg", [], { spawnImpl: failing }),
    "RENDER_FAILED",
  );
});

test("FFprobe checks: a good Reel passes; wrong size, codec, length or layout is caught", () => {
  const good = {
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "15.010" },
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1080,
        height: 1920,
        pix_fmt: "yuv420p",
        avg_frame_rate: "30/1",
      },
      {
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
      },
    ],
  };
  const buffer = mp4Like("ok");
  assert.equal(moovBeforeMdat(buffer), true);
  const ok = checkReelProbe(good, {
    durationSec: 15,
    bytes: 4_000_000,
    buffer,
  });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.summary.fps, 30);

  const bad = structuredClone(good);
  bad.streams[0].width = 1080;
  bad.streams[0].height = 1080;
  bad.streams[1].codec_name = "mp3";
  bad.format.duration = "9";
  const late = Buffer.concat([
    Buffer.from([0, 0, 0, 12]),
    Buffer.from("mdat"),
    Buffer.alloc(4),
    Buffer.from([0, 0, 0, 8]),
    Buffer.from("moov"),
  ]);
  const { problems } = checkReelProbe(bad, {
    durationSec: 15,
    bytes: 4_000_000,
    buffer: late,
  });
  assert.equal(problems.length, 4);
  assert.ok(problems.some((p) => p.includes("1080x1080")));
  assert.ok(problems.some((p) => p.includes("AAC")));
  assert.ok(problems.some((p) => p.includes("expected 15")));
  assert.ok(problems.some((p) => p.includes("fast-start")));

  const noAudio = { ...good, streams: [good.streams[0]] };
  assert.ok(
    checkReelProbe(noAudio, { durationSec: 15, bytes: 1 }).problems.includes(
      "No audio stream",
    ),
  );
});

test("Audio checks: MP3, WAV, AAC and M4A accepted; video and silence refused", () => {
  const audio = (format_name, codec_name, extra = {}) => ({
    format: { format_name, duration: "31.5", bit_rate: "192000" },
    streams: [
      { codec_type: "audio", codec_name, sample_rate: "44100", channels: 2 },
      ...(extra.streams || []),
    ],
  });
  assert.equal(checkAudioProbe(audio("mp3", "mp3")).summary.format, "mp3");
  assert.equal(
    checkAudioProbe(audio("wav", "pcm_s16le")).summary.format,
    "wav",
  );
  assert.equal(checkAudioProbe(audio("aac", "aac")).summary.format, "aac");
  assert.equal(
    checkAudioProbe(audio("mov,mp4,m4a,3gp,3g2,mj2", "aac")).summary.format,
    "m4a",
  );
  assert.equal(checkAudioProbe(audio("mp3", "mp3")).summary.durationSec, 31.5);
  // Cover art in an MP3 is fine; real video isn't.
  assert.deepEqual(
    checkAudioProbe(
      audio("mp3", "mp3", {
        streams: [{ codec_type: "video", disposition: { attached_pic: 1 } }],
      }),
    ).problems,
    [],
  );
  assert.ok(
    checkAudioProbe(
      audio("mov,mp4,m4a,3gp,3g2,mj2", "aac", {
        streams: [{ codec_type: "video", disposition: {} }],
      }),
    ).problems.length,
  );
  assert.ok(
    checkAudioProbe({
      format: { format_name: "mp3", duration: "3" },
      streams: [],
    }).problems.includes("The file has no audio"),
  );
  assert.ok(
    checkAudioProbe(audio("ogg", "vorbis")).problems.some((p) =>
      p.includes("MP3, WAV, AAC or M4A"),
    ),
  );
});

test("Still frame keeps the whole picture on a 9:16 background (blur, dark, light; 2x for zoom)", async () => {
  const square = await sharp({
    create: { width: 1080, height: 1080, channels: 3, background: "#1e88e5" },
  })
    .png()
    .toBuffer();
  for (const [background, scale] of [
    ["blur", 1],
    ["dark", 2],
    ["light", 1],
  ]) {
    const still = await composeStill(square, { background, scale });
    const meta = await sharp(still).metadata();
    assert.equal(meta.width, 1080 * scale);
    assert.equal(meta.height, 1920 * scale);
    assert.equal(meta.format, "jpeg");
  }
});

// --- render queue ------------------------------------------------------------------

test("Saving Reel settings queues one render; the video is stored and the post becomes approvable", async () => {
  const t = setup();
  const post = await t.newPost();
  // Picture posts can be approved straight away; a Reel needs its video.
  const saved = await t.reels.saveReel(
    {
      postId: post.postId,
      expectedRevision: post.revision,
      config: reelConfig(),
    },
    STAFF,
  );
  assert.equal(saved.unchanged, false);
  assert.equal(t.kicks.render, 1);
  let view = t.social.view(saved.post);
  assert.equal(view.format, "reel");
  assert.equal(view.reel.render.status, "queued");
  assert.equal(view.reel.ready, false);
  assert.ok(view.checks.problems.some((p) => p.check === "video"));
  await rejects(t.approve(post.postId), "SOCIAL_POST_NOT_READY");

  // Same settings again: no second render.
  const again = await t.reels.saveReel(
    { postId: post.postId, config: reelConfig() },
    STAFF,
  );
  assert.equal(again.unchanged, true);
  assert.equal(t.kicks.render, 1);

  const result = await t.reels.renderNext();
  assert.equal(result.rendered, 1);
  assert.equal((await t.reels.renderNext()).rendered, 0, "queue empty");
  assert.equal(t.renders.length, 1);
  assert.equal(t.renders[0].config.durationSec, 15);
  assert.match(
    t.renders[0].comment,
    new RegExp(`aquakart-reel:${post.postId}:`),
  );
  assert.match(
    t.storage.uploads[0],
    new RegExp(`^aquakart/social-reels/reel_${post.postId}_[a-f0-9]{16}$`),
  );
  view = t.social.view(await t.raw(post.postId));
  assert.equal(view.reel.ready, true);
  assert.equal(view.reel.render.status, "ready");
  assert.equal(view.reel.video.width, 1080);
  assert.equal(view.reel.video.height, 1920);
  assert.match(
    view.reel.video.url,
    /^https:\/\/res\.cloudinary\.com\/.+\.mp4$/,
  );
  assert.equal(view.checks.readyForReview, true);
  const approved = await t.approve(post.postId);
  assert.equal(approved.post.status, "approved");
  assert.equal(t.graph.calls.createContainer, 0, "rendering never publishes");
});

test("Changing any render setting drops the video, the approval and a pending schedule", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  await t.reels.renderNext();
  await t.approve(post.postId);
  const before = await t.raw(post.postId);
  const oldVideo = before.reel.render.video.publicId;
  t.clock.advance(5 * 60000);
  await t.scheduler.schedule(
    {
      postId: post.postId,
      at: new Date(t.clock.now().getTime() + 3600000).toISOString(),
    },
    STAFF,
  );
  const changed = await t.reels.saveReel(
    { postId: post.postId, config: reelConfig({ effect: "none" }) },
    STAFF,
  );
  const view = t.social.view(changed.post);
  assert.equal(view.status, "draft", "approval dropped");
  assert.equal(view.reel.video, null, "old video no longer shown");
  assert.equal(view.reel.render.status, "queued");
  assert.equal(view.publishSchedule.state, "cancelled");
  assert.deepEqual(t.storage.destroyed, [oldVideo]);
  await rejects(t.approve(post.postId), "SOCIAL_POST_NOT_READY");
});

test("A render finishing after the settings changed is thrown away; failures retry, then fail and can be re-queued", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  // Change the settings while the first render is running.
  const original = t.renderer.render;
  t.renderer.render = async (args) => {
    await t.reels.saveReel(
      { postId: post.postId, config: reelConfig({ durationSec: 20 }) },
      STAFF,
    );
    return original(args);
  };
  const stale = await t.reels.renderNext();
  assert.equal(stale.stale, true);
  assert.equal(t.storage.destroyed.length, 1, "stale upload deleted");
  t.renderer.render = original;
  const fresh = await t.reels.renderNext();
  assert.equal(fresh.rendered, 1);
  assert.equal((await t.raw(post.postId)).reel.render.video.durationSec, 20);

  // A temporary storage problem retries; an invalid video fails.
  const other = await t.newPost({ caption: `${CAPTION} #Two` });
  await t.reels.saveReel({ postId: other.postId, config: reelConfig() }, STAFF);
  t.renderer.fail = Object.assign(new Error("Cloudinary down"), {
    code: "STORAGE_UNAVAILABLE",
  });
  const retry = await t.reels.renderNext();
  assert.equal(retry.retry, true);
  assert.equal((await t.raw(other.postId)).reel.render.status, "queued");
  // V3 M1: a retried render waits for its backoff.
  assert.equal((await t.reels.renderNext()).rendered, 0);
  t.clock.advance(2 * 60000);
  t.renderer.fail = Object.assign(
    new Error("The video failed its checks: No audio stream"),
    { code: "RENDER_INVALID" },
  );
  const failed = await t.reels.renderNext();
  assert.equal(failed.retry, false);
  const view = t.social.view(await t.raw(other.postId));
  assert.equal(view.reel.render.status, "failed");
  assert.equal(view.reel.render.error.code, "RENDER_INVALID");
  assert.ok(
    view.checks.problems.some((p) => p.message.includes("failed to render")),
  );
  t.renderer.fail = null;
  await t.reels.rerender({ postId: other.postId }, STAFF);
  assert.equal((await t.reels.renderNext()).rendered, 1);
  await rejects(
    t.reels.rerender({ postId: other.postId }, STAFF),
    "RENDER_NOT_FAILED",
  );
});

test("A render left half-way by a restart is picked up again after its lease", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  // Simulate a crash: claimed (rendering) but never finished.
  await t.store.claimReelRender(
    t.clock.now(),
    new Date(t.clock.now().getTime() + 15 * 60000),
    3,
  );
  assert.equal((await t.reels.renderNext()).rendered, 0, "lease still held");
  t.clock.advance(16 * 60000);
  assert.equal((await t.reels.renderNext()).rendered, 1);
  assert.equal((await t.raw(post.postId)).reel.render.attempts, 2);
});

test("Back to a picture post removes the video and needs approval again", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  await t.reels.renderNext();
  await t.approve(post.postId);
  const { post: back } = await t.reels.removeReel(
    { postId: post.postId },
    STAFF,
  );
  const view = t.social.view(back);
  assert.equal(view.format, "image");
  assert.equal(view.reel, null);
  assert.equal(view.status, "draft");
  assert.equal(t.storage.destroyed.length, 1);
  // A picture change is refused while it's a Reel.
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  await rejects(
    t.social.editSocialPost(
      { postId: post.postId, mediaId: "64b000000000000000000123" },
      STAFF,
    ),
    "SOCIAL_POST_NOT_EDITABLE",
  );
});

// --- publishing --------------------------------------------------------------------

test("Publishing a Reel uses media_type=REELS with the video URL, once; the video is never cleaned up", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  await t.reels.renderNext();
  await t.approve(post.postId);
  const published = await t.social.publishSocialPost(
    { postId: post.postId },
    STAFF,
  );
  assert.equal(published.post.status, "published");
  assert.equal(t.graph.calls.createContainer, 1);
  const container = [...t.graph.containers.values()][0];
  assert.equal(container.mediaType, "REELS");
  const video = (await t.raw(post.postId)).reel.render.video;
  assert.equal(container.videoUrl, video.url);
  assert.equal(container.imageUrl, undefined);
  const asset = t.store.assets[0];
  assert.equal(asset.mediaType, "REELS");
  assert.equal(asset.status, "PUBLISHED_VERIFIED");
  assert.equal(asset.cleanupStatus, "none");
  assert.ok(published.post.publishing.instagram.permalink);
  // Again: already published, nothing new sent to Meta.
  const again = await t.social.publishSocialPost(
    { postId: post.postId },
    STAFF,
  );
  assert.equal(again.alreadyPublished, true);
  assert.equal(t.graph.calls.publishContainer, 1);
});

test("A Reel without a ready video can't be published", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  await rejects(
    t.social.publishSocialPost({ postId: post.postId }, STAFF),
    "REEL_NOT_READY",
  );
  assert.equal(t.graph.calls.createContainer, 0);
});

// --- scheduling ----------------------------------------------------------------------

test("Old scheduledFor values and unscheduled approved posts are never published", async () => {
  const t = setup();
  const post = await t.newPost({ scheduledFor: "2026-12-01T03:30:00.000Z" });
  await t.approve(post.postId);
  t.clock.advance(24 * 3600000);
  const summary = await t.scheduler.publishDue();
  assert.deepEqual(summary, { published: 0, retrying: 0, failed: 0 });
  assert.equal(t.graph.calls.createContainer, 0);
  assert.equal((await t.raw(post.postId)).status, "approved");
});

test("Schedule needs an approved, ready post and a future time; it publishes only when due", async () => {
  const t = setup();
  const post = await t.newPost();
  await rejects(
    t.scheduler.schedule({ postId: post.postId, at: null }, STAFF),
    "SOCIAL_POST_NOT_APPROVED",
  );
  await t.reels.saveReel({ postId: post.postId, config: reelConfig() }, STAFF);
  await t.reels.renderNext();
  await t.approve(post.postId);
  const inPast = new Date(t.clock.now().getTime() - 60000).toISOString();
  await rejects(
    t.scheduler.schedule({ postId: post.postId, at: inPast }, STAFF),
    "VALIDATION_FAILED",
  );
  await rejects(
    t.scheduler.schedule({ postId: post.postId, at: "tomorrow" }, STAFF),
    "VALIDATION_FAILED",
  );
  const at = new Date(t.clock.now().getTime() + 2 * 3600000).toISOString();
  const { post: scheduled } = await t.scheduler.schedule(
    { postId: post.postId, at },
    STAFF,
  );
  const view = t.social.view(scheduled);
  assert.equal(view.publishSchedule.state, "scheduled");
  assert.equal(view.publishSchedule.at, at);
  assert.equal(view.publishSchedule.mode, "later");
  assert.equal(t.kicks.publish, 0);

  assert.equal((await t.scheduler.publishDue()).published, 0, "not due yet");
  // Reschedule earlier, then let it come due.
  const sooner = new Date(t.clock.now().getTime() + 30 * 60000).toISOString();
  await t.scheduler.schedule({ postId: post.postId, at: sooner }, STAFF);
  t.clock.advance(31 * 60000);
  const summary = await t.scheduler.publishDue();
  assert.equal(summary.published, 1);
  const done = t.social.view(await t.raw(post.postId));
  assert.equal(done.status, "published");
  assert.equal(done.publishSchedule.state, "published");
  assert.equal(t.notices[0].type, "published");
  assert.equal((await t.scheduler.publishDue()).published, 0, "never twice");
  assert.equal(t.graph.calls.publishContainer, 1);
});

test("Publish now works for picture posts too; cancel stops a scheduled post", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.approve(post.postId);
  await t.scheduler.schedule({ postId: post.postId, at: null }, STAFF);
  assert.equal(t.kicks.publish, 1, "publish job started at once");
  assert.equal((await t.scheduler.publishDue()).published, 1);
  const container = [...t.graph.containers.values()][0];
  assert.equal(container.mediaType, "IMAGE");

  const other = await t.newPost({ caption: `${CAPTION} #Later` });
  await t.approve(other.postId);
  const at = new Date(t.clock.now().getTime() + 3600000).toISOString();
  await t.scheduler.schedule({ postId: other.postId, at }, STAFF);
  const { post: cancelled } = await t.scheduler.cancel(
    { postId: other.postId },
    STAFF,
  );
  assert.equal(t.social.view(cancelled).publishSchedule.state, "cancelled");
  t.clock.advance(2 * 3600000);
  assert.equal((await t.scheduler.publishDue()).published, 0);
  await rejects(
    t.scheduler.cancel({ postId: other.postId }, STAFF),
    "NOT_SCHEDULED",
  );
});

test("Editing or rejecting a scheduled post cancels it; editing while publishing is refused", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.approve(post.postId);
  const at = new Date(t.clock.now().getTime() + 3600000).toISOString();
  await t.scheduler.schedule({ postId: post.postId, at }, STAFF);
  const { post: edited } = await t.social.editSocialPost(
    { postId: post.postId, caption: `${CAPTION} #Edited` },
    STAFF,
  );
  assert.equal(edited.status, "draft");
  assert.equal(edited.publishSchedule.state, "cancelled");

  await t.approve(post.postId);
  await t.scheduler.schedule({ postId: post.postId, at }, STAFF);
  const { post: rejected } = await t.social.reviewSocialPost(
    { postId: post.postId, decision: "rejected", note: "Wrong offer" },
    STAFF,
  );
  assert.equal(rejected.publishSchedule.state, "cancelled");

  await t.social.editSocialPost(
    { postId: post.postId, caption: `${CAPTION} #Again` },
    STAFF,
  );
  await t.approve(post.postId);
  await t.scheduler.schedule({ postId: post.postId, at }, STAFF);
  t.clock.advance(2 * 3600000);
  await t.store.claimDuePublish(
    t.clock.now(),
    new Date(t.clock.now().getTime() + 600000),
  );
  await rejects(
    t.social.editSocialPost(
      { postId: post.postId, caption: `${CAPTION} #Late` },
      STAFF,
    ),
    "PUBLISH_IN_PROGRESS",
  );
  await rejects(
    t.scheduler.cancel({ postId: post.postId }, STAFF),
    "PUBLISH_IN_PROGRESS",
  );
});

test("A temporary Meta failure retries later; a refusal fails with an alert; a crashed publish is recovered", async () => {
  const t = setup();
  const post = await t.newPost();
  await t.approve(post.postId);
  await t.scheduler.schedule({ postId: post.postId, at: null }, STAFF);
  t.graph.failCreate = new GraphError(
    "META_TIMEOUT",
    "Meta did not answer in time",
    { transient: true },
  );
  const first = await t.scheduler.publishDue();
  assert.equal(first.retrying, 1);
  let view = t.social.view(await t.raw(post.postId));
  assert.equal(view.status, "approved");
  assert.equal(view.publishSchedule.state, "scheduled");
  assert.equal(view.publishSchedule.lastError.code, "META_TIMEOUT");
  assert.equal(
    (await t.scheduler.publishDue()).retrying,
    0,
    "waits for the retry time",
  );
  t.graph.failCreate = null;
  t.clock.advance(3 * 60000);
  assert.equal((await t.scheduler.publishDue()).published, 1);
  view = t.social.view(await t.raw(post.postId));
  assert.equal(view.publishSchedule.state, "published");
  assert.equal(view.publishSchedule.attempts, 2);

  const refused = await t.newPost({ caption: `${CAPTION} #Refused` });
  await t.approve(refused.postId);
  await t.scheduler.schedule({ postId: refused.postId, at: null }, STAFF);
  t.graph.failCreate = new GraphError(
    "META_REQUEST_REJECTED",
    "The media is not valid",
  );
  assert.equal((await t.scheduler.publishDue()).failed, 1);
  view = t.social.view(await t.raw(refused.postId));
  assert.equal(view.publishSchedule.state, "failed");
  assert.equal(view.status, "approved");
  assert.equal(t.notices.at(-1).type, "failed");
  t.graph.failCreate = null;

  // Crash recovery: a claimed publish whose lease ran out is picked up.
  const crashed = await t.newPost({ caption: `${CAPTION} #Crash` });
  await t.approve(crashed.postId);
  await t.scheduler.schedule({ postId: crashed.postId, at: null }, STAFF);
  await t.store.claimDuePublish(
    t.clock.now(),
    new Date(t.clock.now().getTime() + 20 * 60000),
  );
  assert.equal((await t.scheduler.publishDue()).published, 0, "lease held");
  t.clock.advance(21 * 60000);
  assert.equal((await t.scheduler.publishDue()).published, 1);
  assert.equal((await t.raw(crashed.postId)).status, "published");
});

test("Publish blockers explain what's missing", () => {
  const view = {
    status: "draft",
    platforms: ["instagram"],
    format: "reel",
    reel: { ready: false },
    checks: { problems: [{ check: "video", message: "x" }] },
  };
  // Silent Reels are on by default (V3 M1)...
  assert.deepEqual(
    publishBlockers(view, { instagramConfigured: false }).map((b) => b.code),
    ["SOCIAL_POST_NOT_APPROVED", "INSTAGRAM_NOT_CONFIGURED", "REEL_NOT_READY"],
  );
  // ...and a track is required only when an administrator switched them off.
  assert.deepEqual(
    publishBlockers(view, {
      instagramConfigured: false,
      allowSilentPublish: false,
    }).map((b) => b.code),
    [
      "SOCIAL_POST_NOT_APPROVED",
      "INSTAGRAM_NOT_CONFIGURED",
      "AUDIO_REQUIRED",
      "REEL_NOT_READY",
    ],
  );
  assert.deepEqual(
    publishBlockers(view, {
      instagramConfigured: false,
      allowSilentPublish: true,
    }).map((b) => b.code),
    ["SOCIAL_POST_NOT_APPROVED", "INSTAGRAM_NOT_CONFIGURED", "REEL_NOT_READY"],
  );
  assert.deepEqual(
    publishBlockers(
      {
        status: "approved",
        platforms: ["instagram"],
        format: "image",
        reel: null,
        checks: { problems: [] },
      },
      { instagramConfigured: true },
    ),
    [],
  );
});

// --- picture instead of a Reel (no audio) ------------------------------------

test("The 4:5 feed picture keeps the whole 9:16 artwork on a blurred background", async () => {
  const { makeFeedPicture, isReelArtwork } =
    await import("../src/social/feedPicture.js");
  const art = await sharp({
    create: { width: 1080, height: 1920, channels: 3, background: "#0EA5C6" },
  })
    .png()
    .toBuffer();
  const feed = await makeFeedPicture(art);
  const meta = await sharp(feed.buffer).metadata();
  assert.equal(meta.width, 1080);
  assert.equal(meta.height, 1350);
  assert.equal(meta.format, "jpeg");
  assert.match(feed.sha256, /^[a-f0-9]{64}$/);
  assert.equal(isReelArtwork({ width: 1080, height: 1920 }), true);
  assert.equal(isReelArtwork({ width: 1080, height: 1350 }), false);
});

const reelArtPost = async (t) => {
  const sha = createHash("sha256").update(randomBytes(16)).digest("hex");
  const media = await t.store.createMedia({
    sha256: sha,
    publicId: `Blogs/mcp_${sha.slice(0, 32)}`,
    secureUrl: `https://res.cloudinary.com/demo/image/upload/Blogs/mcp_${sha.slice(0, 32)}.jpg`,
    format: "jpg",
    bytes: 2000,
    width: 1080,
    height: 1920,
    source: "upload-url",
    status: "active",
  });
  const { post } = await t.social.createSocialDraft(
    {
      mediaId: String(media._id),
      platforms: ["instagram"],
      title: "Why a softener with a sand filter?",
      caption: CAPTION,
      altText: "Filter tanks on a terrace",
    },
    { ...SOCIAL, reelArtwork: true },
  );
  return post;
};

const pictureReels = (t, made) =>
  createReelService({
    store: t.store,
    audioLibrary: {
      load: async () => AUDIO,
      recommend: async () =>
        t.hasAudio ? [{ audio: AUDIO, reasons: [] }] : [],
    },
    renderer: t.renderer,
    storage: t.storage,
    fetchImage: async () => Buffer.from("img"),
    fetchAudio: async () => Buffer.from("ID3audio"),
    clock: t.clock.now,
    getSettings: async () => ({
      social: { reels: { allowSilentPublish: !t.silentOff } },
    }),
    log: { log: () => {}, error: () => {} },
    makeFeedMedia: async (art) => {
      made.push(art.sha256);
      const sha = createHash("sha256")
        .update(`feed:${art.sha256}`)
        .digest("hex");
      return {
        mediaId: "64b0000000000000000000f1",
        publicId: `Blogs/mcp_${sha.slice(0, 32)}`,
        imageUrl: `https://res.cloudinary.com/demo/image/upload/Blogs/mcp_${sha.slice(0, 32)}.jpg`,
        width: 1080,
        height: 1350,
        format: "jpg",
        bytes: 1500,
        sha256: sha,
      };
    },
  });

test("Post as a picture: 9:16 artwork gets a 4:5 version, can be approved, and a later Reel uses the original", async () => {
  const t = setup();
  const made = [];
  const reels = pictureReels(t, made);
  const post = await reelArtPost(t);
  const stuck = t.social.view(await t.raw(post.postId));
  assert.equal(stuck.needsFeedPicture, true);
  assert.match(stuck.checks.problems[0].message, /Post as a picture/);
  await rejects(t.approve(post.postId), "SOCIAL_POST_NOT_READY");

  const { post: picture } = await reels.usePicture(
    { postId: post.postId },
    STAFF,
  );
  const view = t.social.view(picture);
  assert.equal(view.format, "image");
  assert.equal(view.image.height, 1350);
  assert.equal(view.needsFeedPicture, false);
  assert.equal(view.reelArtwork.height, 1920);
  assert.equal(view.checks.readyForReview, true);
  assert.equal(made.length, 1);
  await t.approve(post.postId);
  // Again: nothing to change.
  const again = await reels.usePicture({ postId: post.postId }, STAFF);
  assert.equal(again.unchanged, true);

  // Making a Reel later goes back to the 9:16 original.
  const { post: reel } = await reels.saveReel(
    { postId: post.postId, config: reelConfig() },
    STAFF,
  );
  assert.equal(reel.format, "reel");
  assert.equal(reel.media.height, 1920);
  assert.equal((await t.raw(post.postId)).reelArtwork, undefined);
});

test("A waiting-for-audio Reel can be posted as a picture instead", async () => {
  const t = setup();
  t.silentOff = true;
  const reels = pictureReels(t, []);
  const post = await reelArtPost(t);
  const { post: waiting } = await reels.saveReel(
    { postId: post.postId, config: { autoAudio: true } },
    STAFF,
  );
  assert.equal(waiting.reel.render.status, "waiting_audio");
  assert.equal(await reels.audioAvailable(post.postId), false);
  t.hasAudio = true;
  assert.equal(await reels.audioAvailable(post.postId), true);
  const { post: picture } = await reels.usePicture(
    { postId: post.postId },
    STAFF,
  );
  assert.equal(picture.format, "image");
  assert.equal(picture.reel, undefined);
  assert.equal(picture.media.height, 1350);
});

// --- slide Reels -------------------------------------------------------------

const slideArtPng = (seed) =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536">
  <rect width="1024" height="1536" fill="#1d2c3a"/>
  <rect x="${320 + seed * 20}" y="220" width="210" height="660" rx="90" fill="#1f5fb8"/>
</svg>`),
  )
    .png()
    .toBuffer();

const slideLogoPng = () =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180">
  <rect x="0" y="20" width="140" height="140" rx="70" fill="#ffffff"/>
  <rect x="170" y="60" width="440" height="60" rx="8" fill="#ffffff"/>
</svg>`),
  )
    .png()
    .toBuffer();

const SLIDE_ART = (n) => ({
  url: `https://res.cloudinary.com/demo/image/upload/slide${n}.png`,
  sha256: createHash("sha256").update(`slide${n}`).digest("hex"),
  source: n === 1 ? "photo" : "detail",
  check:
    n === 1
      ? {
          passed: true,
          score: 8,
          productBox: { x: 0.3, y: 0.14, width: 0.25, height: 0.45 },
          detailBox: { x: 0.31, y: 0.14, width: 0.2, height: 0.14 },
        }
      : null,
});

const SLIDES_INPUT = () => [
  {
    id: "s1",
    role: "hook",
    eyebrow: "Power bill",
    headline: "Does a water softener raise your power bill?",
    answer: "Barely. It draws power mainly during its short regeneration.",
    art: SLIDE_ART(1),
  },
  {
    id: "s2",
    role: "value",
    eyebrow: "Upkeep",
    headline: "Keep running costs low",
    points: [
      "Set regeneration for night hours",
      "Top up salt before the tank runs empty",
    ],
    cta: "More on aquakart.co.in",
    art: SLIDE_ART(2),
  },
];

const slideWorld = async () => {
  const t = setup();
  const files = new Map();
  for (const n of [1, 2]) files.set(SLIDE_ART(n).url, await slideArtPng(n));
  const logo = await slideLogoPng();
  const fetchImage = async ({ imageUrl }) => {
    if (!files.has(imageUrl)) throw new Error(`no file ${imageUrl}`);
    return files.get(imageUrl);
  };
  const slideRenders = [];
  t.renderer.renderSlides = async (args) => {
    slideRenders.push(args);
    const total = args.config.durationSec;
    return {
      buffer: mp4Like(args.comment),
      summary: {
        durationSec: total,
        width: 1080,
        height: 1920,
        fps: 30,
        videoCodec: "h264",
        audioCodec: args.audio ? "aac" : "aac",
        audioSampleRate: 48000,
        slides: args.slides.length,
      },
    };
  };
  const settings = {
    images: {
      logo: {
        whiteUrl: "https://res.cloudinary.com/demo/logo-white.png",
        widthPercent: 16,
        clearSpaceRatio: 0.25,
      },
    },
    social: { reels: { allowSilentPublish: false } },
  };
  const reels = createReelService({
    store: t.store,
    audioLibrary: {
      load: async () => {
        throw Object.assign(new Error("gone"), { code: "AUDIO_NOT_FOUND" });
      },
      recommend: async () => [],
    },
    renderer: t.renderer,
    storage: t.storage,
    fetchImage,
    fetchAudio: async () => Buffer.from("ID3audio"),
    fetchLogo: async () => logo,
    clock: t.clock.now,
    getSettings: async () => settings,
    log: { log: () => {}, error: () => {} },
  });
  const uploads = [];
  const paidCalls = { generate: [], checks: 0 };
  let verdict = { passed: true };
  const editor = createSlideEditor({
    store: t.store,
    reels,
    fetchImage,
    fetchLogo: async () => logo,
    getSettings: async () => settings,
    upload: async (buffer, publicId) => {
      const url = `https://res.cloudinary.com/demo/image/upload/${publicId}.jpg`;
      files.set(url, buffer);
      uploads.push(publicId);
      return { secure_url: url, public_id: publicId };
    },
    paid: async () => ({
      imageService: {
        generate: async (request) => {
          paidCalls.generate.push(request);
          const url = `https://res.cloudinary.com/demo/image/upload/${request.key.replace(/:/g, "_")}.png`;
          const buffer = await slideArtPng(5);
          files.set(url, buffer);
          return { url, buffer, key: request.key };
        },
      },
      claudeJson: async () => {
        paidCalls.checks += 1;
        return {
          data: {
            relevant: verdict.passed,
            productPresent: true,
            productAccuracy: "accurate",
            productProminence: "strong",
            peopleVisible: false,
            peopleObscureProduct: false,
            textOrLogoVisible: false,
            defects: false,
            brandFit: true,
            score: verdict.passed ? 8 : 3,
            problems: verdict.passed ? [] : ["shows a different product"],
            productBox: { x: 0.3, y: 0.1, width: 0.4, height: 0.5 },
            detailBox: null,
            summary: "ok",
          },
          model: "claude",
        };
      },
    }),
  });
  return {
    ...t,
    reels,
    editor,
    slideRenders,
    uploads,
    paidCalls,
    files,
    setVerdict: (v) => {
      verdict = v;
    },
  };
};

const toSlides = (t, post, extra = {}) =>
  t.reels.saveReel(
    {
      postId: post.postId,
      expectedRevision: post.revision,
      config: {
        mode: "slides",
        slides: SLIDES_INPUT(),
        audioMode: "automatic",
        ...extra,
      },
    },
    STAFF,
  );

test("Slide Reel: no audio never blocks it; one render with a still logo, cover after the text, publishable", async () => {
  const t = await slideWorld();
  const post = await t.newPost();
  const saved = await toSlides(t, post);
  const raw = await t.raw(post.postId);
  assert.equal(raw.reel.config.mode, "slides");
  assert.equal(raw.reel.config.durationSec, 13.2);
  assert.equal(raw.reel.coverOffsetMs, 1500);
  // Silent Reels are switched off here, yet the slides still queue.
  assert.equal(raw.reel.render.status, "queued");
  const view = t.social.view(saved.post);
  assert.equal(view.reel.mode, "slides");
  assert.equal(view.reel.slidesAvailable, true);
  assert.equal(view.reel.coverOffsetMs, 1500);
  assert.equal(view.reel.config.slides.length, 2);
  assert.deepEqual(
    publishBlockers(view, {
      instagramConfigured: true,
      allowSilentPublish: false,
    }).filter((b) => /AUDIO/.test(b.code || b)),
    [],
  );

  const result = await t.reels.renderNext();
  assert.equal(result.rendered, 1);
  assert.equal(t.renders.length, 0, "the single-picture renderer isn't used");
  const [render] = t.slideRenders;
  assert.equal(render.slides.length, 2);
  assert.equal(render.audio, null);
  assert.deepEqual(render.transition, { type: "crossfade", durationSec: 0.8 });
  assert.ok(render.logo.x > 540, "logo sits right of the headline");
  assert.ok(Buffer.isBuffer(render.logo.data));
  assert.equal((await t.raw(post.postId)).reel.render.status, "ready");

  await t.approve(post.postId);
  const published = await t.social.publishSocialPost(
    { postId: post.postId },
    STAFF,
  );
  assert.equal(published.post.status, "published");
  const container = [...t.graph.containers.values()][0];
  assert.equal(container.mediaType, "REELS");
  assert.equal(container.thumbOffsetMs, 1500);
});

test("Slide edits re-render and drop the approval; previews show every slide with its checks", async () => {
  const t = await slideWorld();
  const post = await t.newPost();
  await toSlides(t, post);
  await t.reels.renderNext();
  await t.approve(post.postId);

  const preview = await t.editor.preview({
    postId: post.postId,
    slides: SLIDES_INPUT(),
    transition: { type: "fade_navy", durationSec: 1 },
  });
  assert.equal(preview.previews.length, 2);
  assert.match(preview.previews[0].image, /^data:image\/jpeg;base64,/);
  assert.ok(preview.previews.every((p) => p.ok));
  assert.equal(preview.durationSec, 13);
  const meta = await sharp(
    Buffer.from(preview.previews[1].image.split(",")[1], "base64"),
  ).metadata();
  assert.deepEqual([meta.width, meta.height], [540, 960]);
  // Nothing saved by a preview.
  assert.equal((await t.raw(post.postId)).status, "approved");

  await assert.rejects(
    t.editor.preview({
      postId: post.postId,
      slides: [{ ...SLIDES_INPUT()[0], answer: "" }, SLIDES_INPUT()[1]],
    }),
    (e) => e.code === "VALIDATION_FAILED",
  );

  const edited = SLIDES_INPUT();
  edited[1].headline = "Keep upkeep costs low";
  const raw = await t.raw(post.postId);
  await t.reels.saveReel(
    {
      postId: post.postId,
      expectedRevision: t.social.view(raw).revision,
      config: { mode: "slides", slides: edited, audioMode: "automatic" },
    },
    STAFF,
  );
  const after = await t.raw(post.postId);
  assert.equal(after.status, "draft", "approval dropped");
  assert.equal(after.reel.render.status, "queued");
  assert.equal(after.reel.config.slides[1].headline, "Keep upkeep costs low");
});

test("A new picture for one slide: free crops, or one paid photo that must pass the check", async () => {
  const t = await slideWorld();
  const post = await t.newPost();
  await toSlides(t, post);
  const revision = async () => t.social.view(await t.raw(post.postId)).revision;

  const wide = await t.editor.changeSlideArt(
    {
      postId: post.postId,
      expectedRevision: await revision(),
      slideId: "s2",
      source: "reuse",
    },
    STAFF,
  );
  assert.equal(wide.art.source, "reuse");
  assert.equal(t.paidCalls.generate.length, 0);
  assert.equal(
    (await t.raw(post.postId)).reel.config.slides[1].art.source,
    "reuse",
  );
  // Slide 1 can only get a photo.
  await assert.rejects(
    t.editor.changeSlideArt(
      { postId: post.postId, slideId: "s1", source: "detail" },
      STAFF,
    ),
    (e) => e.code === "VALIDATION_FAILED",
  );
  // A paid photo needs the creative direction Blog Automation stored.
  await assert.rejects(
    t.editor.changeSlideArt(
      {
        postId: post.postId,
        slideId: "s2",
        source: "photo",
        requestId: "req-12345678",
      },
      STAFF,
    ),
    (e) => e.code === "DIRECTION_MISSING",
  );
  await t.store.updateSocialPost(
    post.postId,
    {},
    {
      $set: {
        "campaign.slideDirection": {
          message: "Softeners use little power",
          composition: "technical_spotlight",
          subjects: [
            {
              name: "water softener",
              look: "a tall blue vessel with a valve head",
              role: "hero",
            },
          ],
          humanPresence: { needed: false, reason: "none" },
          people: null,
          scene: "A softener in a tiled utility room at a low angle",
          lighting: "soft daylight",
          background: "slate tiles",
          detail: null,
          motion: "still",
        },
      },
    },
  );
  t.setVerdict({ passed: false });
  await assert.rejects(
    t.editor.changeSlideArt(
      {
        postId: post.postId,
        expectedRevision: await revision(),
        slideId: "s2",
        source: "photo",
        scene: "A white brine tank with clean salt, the vessel behind it",
        requestId: "req-12345678",
      },
      STAFF,
    ),
    (e) => e.code === "SLIDE_PHOTO_REJECTED",
  );
  assert.equal(
    (await t.raw(post.postId)).reel.config.slides[1].art.source,
    "reuse",
    "a rejected photo is never used",
  );
  t.setVerdict({ passed: true });
  const photo = await t.editor.changeSlideArt(
    {
      postId: post.postId,
      expectedRevision: await revision(),
      slideId: "s2",
      source: "photo",
      scene: "A white brine tank with clean salt, the vessel behind it",
      requestId: "req-87654321",
    },
    STAFF,
  );
  assert.equal(photo.art.source, "photo");
  assert.deepEqual(
    t.paidCalls.generate.map((r) => r.key),
    [
      `social:${post.postId}:s2:req-12345678`,
      `social:${post.postId}:s2:req-87654321`,
    ],
  );
  assert.equal(t.paidCalls.generate[0].size, "1024x1536");
  assert.match(t.paidCalls.generate[0].prompt, /brine tank/);
});

test("Single picture ⇄ slides: each mode keeps its settings for the way back", async () => {
  const t = await slideWorld();
  const post = await t.newPost();
  await toSlides(t, post);
  const revision = async () => t.social.view(await t.raw(post.postId)).revision;
  const single = await t.editor.switchMode(
    { postId: post.postId, expectedRevision: await revision(), mode: "single" },
    STAFF,
  );
  let raw = await t.raw(post.postId);
  assert.equal(raw.reel.config.mode, "single");
  assert.equal(raw.reel.slidesConfig.slides.length, 2);
  assert.equal(raw.reel.coverOffsetMs, null);
  assert.equal(raw.reel.config.durationSec, 10);
  assert.equal(t.social.view(single.post).reel.slidesAvailable, true);
  await t.editor.switchMode(
    { postId: post.postId, expectedRevision: await revision(), mode: "slides" },
    STAFF,
  );
  raw = await t.raw(post.postId);
  assert.equal(raw.reel.config.mode, "slides");
  assert.equal(raw.reel.config.slides[0].headline, SLIDES_INPUT()[0].headline);
  // A post that never had slides can't switch to them.
  const other = await t.newPost();
  await assert.rejects(
    t.editor.switchMode({ postId: other.postId, mode: "slides" }, STAFF),
    (e) => e.code === "SLIDES_NOT_SET",
  );
});
