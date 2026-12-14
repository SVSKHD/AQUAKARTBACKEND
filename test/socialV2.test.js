import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createLocalFileStore } from "../src/social/audio/localStore.js";
import {
  createStreamSigner,
  parseRange,
} from "../src/social/audio/streamToken.js";
import {
  defaultSegment,
  moodsFor,
  recommendAudio,
} from "../src/social/audio/recommend.js";
import {
  AUREON_REF_PATTERN,
  createAudioLibrary,
} from "../src/social/reels/audioLibrary.js";
import { parseVolume, buildVolumeArgs } from "../src/social/reels/ffmpeg.js";
import { createReelRenderer } from "../src/social/reels/renderer.js";
import { createReelService } from "../src/social/reels/reels.js";
import { createStoryPublisher } from "../src/social/storyPublisher.js";
import {
  destinationsDone,
  createSocialCleanup,
} from "../src/social/cleanup.js";
import {
  extractHashtags,
  rankHashtags,
  topicHashtags,
} from "../src/social/seo/hashtags.js";
import { optimizeCaption } from "../src/social/seo/captionOptimizer.js";
import { createSocialSeo } from "../src/social/seo/index.js";
import { DEFAULT_SETTINGS, validateSettings } from "../src/content/settings.js";
import { PHOTO_FRAMES, renderPhotoSquare } from "../src/content/lib/banner.js";
import { createClock, createMemoryStore } from "./support/mcpFakes.js";
import sharp from "sharp";

// Social media V2: Aureon audio storage, signed streaming, recommendation,
// silence check, still-image Reel defaults, automatic audio, Instagram
// Story publishing, cleanup safety and Social SEO. No network, no FFmpeg.

const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
const tempRoot = () => mkdtemp(path.join(tmpdir(), "aq-audio-"));

// --- Aureon file store -----------------------------------------------------

test("Local store: atomic checked writes, idempotent, refs can't escape", async () => {
  const root = await tempRoot();
  try {
    const store = createLocalFileStore({
      name: "aureon",
      root,
      refPattern: AUREON_REF_PATTERN,
    });
    assert.equal((await store.health()).ok, true);
    const ref = `aud_${"a".repeat(32)}.mp3`;
    const data = Buffer.from("ID3 some audio bytes");
    const put = await store.put(ref, data);
    assert.equal(put.sha256, sha(data));
    // Same bytes again: fine. Different bytes under the same name: refused.
    await store.put(ref, data);
    await assert.rejects(store.put(ref, Buffer.from("other")), {
      code: "REF_TAKEN",
    });
    assert.deepEqual(await store.read(ref), data);
    assert.equal((await store.verify(ref, sha(data))).ok, true);
    assert.equal((await store.verify(ref, "0".repeat(64))).ok, false);
    // No temp files left behind.
    assert.deepEqual(await readdir(root), [ref]);
    for (const bad of ["../etc/passwd", "aud_x.mp3", `sub/${ref}`])
      await assert.rejects(store.read(bad), { code: "BAD_REF" });
    assert.deepEqual(await store.list(), [ref]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Local store: unmounted or missing folder is reported, never created", async () => {
  const missing = path.join(tmpdir(), `aq-missing-${Date.now()}`);
  const store = createLocalFileStore({
    root: missing,
    refPattern: AUREON_REF_PATTERN,
  });
  const health = await store.health();
  assert.equal(health.ok, false);
  assert.match(health.reason, /not mounted/);
  const root = await tempRoot();
  try {
    // A plain folder (same device as its parent) is not a mount.
    const strict = createLocalFileStore({
      root,
      refPattern: AUREON_REF_PATTERN,
      requireMount: true,
    });
    const result = await strict.health();
    assert.equal(result.ok, false);
    assert.match(result.reason, /not mounted from the server's disk/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- signed streaming --------------------------------------------------------

test("Stream links: signed, expire, can't be reused for another id", () => {
  const clock = createClock("2026-12-10T04:00:00.000Z");
  const signer = createStreamSigner({
    secret: "x".repeat(32),
    clock: clock.now,
    ttlSeconds: 600,
  });
  const { exp, sig } = signer.sign("abc");
  assert.equal(signer.verify("abc", exp, sig), true);
  assert.equal(signer.verify("abd", exp, sig), false);
  assert.equal(signer.verify("abc", exp + 1, sig), false);
  assert.equal(signer.verify("abc", exp, `${sig}x`), false);
  clock.advance(601 * 1000);
  assert.equal(signer.verify("abc", exp, sig), false);
  assert.throws(() => createStreamSigner({ secret: "short" }).sign("a"));
});

test("HTTP Range parsing", () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=50-500", 100), { start: 50, end: 99 });
  assert.equal(parseRange("bytes=100-", 100), "invalid");
  assert.equal(parseRange("bytes=5-1", 100), "invalid");
  assert.equal(parseRange("items=0-1", 100), "invalid");
});

// --- recommendation ----------------------------------------------------------

const track = (id, extra) => ({
  _id: id,
  title: "Track",
  category: "instrumental",
  tags: [],
  durationSec: 60,
  usageCount: 0,
  ...extra,
});

test("Audio recommendation: topic mood, word matches, avoids recent repeats", () => {
  const now = new Date("2026-12-10T04:00:00Z");
  assert.deepEqual(moodsFor("How to test TDS at home").slice(0, 1), [
    "educational",
  ]);
  const tracks = [
    track("a", { title: "Bright promo", category: "promotional" }),
    track("b", { title: "Explainer bed", category: "educational" }),
    track("c", { title: "Calm water", category: "ambient", tags: ["water"] }),
  ];
  const [best] = recommendAudio(tracks, {
    topic: "Why your tiles get white stains: a guide",
    now,
  });
  assert.equal(best.audio._id, "b");
  // Used yesterday: another track wins.
  tracks[1].lastUsedAt = new Date("2026-12-09T04:00:00Z");
  tracks[1].usageCount = 3;
  const [next] = recommendAudio(tracks, {
    topic: "Why your tiles get white stains: a guide",
    now,
  });
  assert.notEqual(next.audio._id, "b");
  const [notExcluded] = recommendAudio(tracks, {
    topic: "water",
    exclude: ["c"],
    now,
  });
  assert.notEqual(notExcluded.audio._id, "c");
});

test("Audio segment: 10 s, skips an intro on long tracks, loops short ones", () => {
  assert.deepEqual(defaultSegment({ durationSec: 120 }, 10), {
    startSec: 12,
    endSec: 22,
    loop: false,
  });
  assert.deepEqual(defaultSegment({ durationSec: 20 }, 10), {
    startSec: 0,
    endSec: 10,
    loop: false,
  });
  assert.deepEqual(defaultSegment({ durationSec: 6.5 }, 10), {
    startSec: 0,
    endSec: 6.5,
    loop: true,
  });
});

// --- silence check -----------------------------------------------------------

test("Loudness: volumedetect output is parsed; silent Reels are refused", async () => {
  assert.deepEqual(
    parseVolume(
      "[Parsed_volumedetect_0] mean_volume: -23.4 dB\n[Parsed_volumedetect_0] max_volume: -3.1 dB",
    ),
    { meanDb: -23.4, maxDb: -3.1 },
  );
  assert.equal(parseVolume("max_volume: -inf dB").maxDb, -Infinity);
  assert.ok(buildVolumeArgs("/x.mp4").includes("volumedetect"));

  const goodProbe = {
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "10.0" },
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1080,
        height: 1920,
        pix_fmt: "yuv420p",
        avg_frame_rate: "30/1",
      },
      { codec_type: "audio", codec_name: "aac", sample_rate: "48000" },
    ],
  };
  const fastStart = Buffer.concat([
    Buffer.from([0, 0, 0, 8]),
    Buffer.from("moov"),
    Buffer.from([0, 0, 0, 8]),
    Buffer.from("mdat"),
  ]);
  const image = await sharp({
    create: { width: 64, height: 64, channels: 3, background: "#123456" },
  })
    .png()
    .toBuffer();
  const make = (maxDb) =>
    createReelRenderer({
      run: async (_cmd, args) => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(args.at(-1), fastStart);
        return { stdout: "", stderr: "" };
      },
      probe: async () => goodProbe,
      volume: async () => ({ meanDb: -30, maxDb }),
      keyframes: async () => [0, 2, 4, 6, 8],
    });
  const config = {
    durationSec: 10,
    effect: "none",
    background: "blur",
    fadeVideo: false,
    audio: {
      audioId: "a",
      startSec: 0,
      endSec: 10,
      volume: 1,
      loop: false,
      fadeInSec: 0,
      fadeOutSec: 0,
    },
  };
  const ok = await make(-4).render({
    image,
    audio: { buffer: Buffer.from("x"), format: "mp3" },
    config,
  });
  assert.equal(ok.summary.audioMaxDb, -4);
  await assert.rejects(
    make(-70).render({
      image,
      audio: { buffer: Buffer.from("x"), format: "mp3" },
      config,
    }),
    (error) => error.code === "RENDER_INVALID" && /silent/.test(error.message),
  );
});

// --- Audio Library with Aureon -------------------------------------------------

// Minimal mongoose-like model in memory.
const fakeModel = () => {
  const rows = [];
  let next = 1;
  const query = (list) => {
    const chain = {
      sort: () => chain,
      limit: (n) => {
        list = list.slice(0, n);
        return chain;
      },
      select: () => chain,
      lean: async () => list.map((r) => structuredClone(r)),
    };
    return chain;
  };
  const match = (row, filter) =>
    Object.entries(filter).every(([key, value]) => {
      if (key === "$or") return value.some((part) => match(row, part));
      const actual = key.split(".").reduce((o, k) => o?.[k], row);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        if ("$exists" in value)
          return value.$exists ? actual !== undefined : actual === undefined;
        if ("$ne" in value) return actual !== value.$ne;
        if ("$in" in value) return value.$in.includes(actual);
        if ("$regex" in value)
          return new RegExp(value.$regex, "i").test(actual);
        return false;
      }
      return actual === value;
    });
  const one = (filter) => rows.find((r) => match(r, filter)) || null;
  return {
    rows,
    findOne: (filter) => ({ lean: async () => structuredClone(one(filter)) }),
    findById: (id) => ({
      lean: async () => structuredClone(rows.find((r) => r._id === id) || null),
    }),
    find: (filter = {}) => query(rows.filter((r) => match(r, filter))),
    countDocuments: async (filter = {}) =>
      rows.filter((r) => match(r, filter)).length,
    create: async (doc) => {
      if (rows.some((r) => r.publicId === doc.publicId))
        throw Object.assign(new Error("dup"), { code: 11000 });
      const row = {
        _id: String(next++).padStart(24, "0"),
        createdAt: new Date(),
        ...structuredClone(doc),
      };
      rows.push(row);
      return structuredClone(row);
    },
    updateOne: async (filter, change) => {
      const row = one(filter);
      if (!row) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(change.$set || {})) row[k] = v;
      for (const k of Object.keys(change.$unset || {})) delete row[k];
      for (const [k, v] of Object.entries(change.$inc || {}))
        row[k] = (row[k] || 0) + v;
      return { modifiedCount: 1 };
    },
  };
};

const probeOf = (codec = "mp3") => ({
  format: {
    format_name: codec === "mp3" ? "mp3" : "mov,mp4,m4a",
    duration: "42",
  },
  streams: [
    {
      codec_type: "audio",
      codec_name: codec,
      sample_rate: "44100",
      channels: 2,
    },
  ],
});

const libraryHarness = async ({ importHosts = [], aureonOk = true } = {}) => {
  const root = await tempRoot();
  const Audio = fakeModel();
  const destroyed = [];
  const clock = createClock("2026-12-10T04:00:00.000Z");
  const files = new Map();
  const storage = {
    audioUploadSignature: () => ({ uploadUrl: "u", fields: {} }),
    audioResource: async (publicId) =>
      files.has(publicId)
        ? {
            publicId,
            url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp3`,
            bytes: files.get(publicId).length,
            format: "mp3",
          }
        : null,
    destroyAudio: async (publicId) => destroyed.push(publicId),
    uploadAudio: async (buffer, { publicId }) => ({
      publicId,
      url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp3`,
    }),
  };
  const aureon = aureonOk
    ? createLocalFileStore({
        name: "aureon",
        root,
        refPattern: AUREON_REF_PATTERN,
      })
    : null;
  const library = createAudioLibrary({
    Audio,
    Post: {
      find: () => ({
        select: () => ({ limit: () => ({ lean: async () => [] }) }),
      }),
    },
    storage,
    aureon,
    signer: createStreamSigner({ secret: "s".repeat(32), clock: clock.now }),
    renderer: { probeAudio: async () => probeOf() },
    download: async (url) =>
      files.get(url.match(/(aquakart\/social-audio\/aud_[a-f0-9]+)/)[1]),
    downloadExternal: async () => Buffer.from("ID3 imported licensed track"),
    getSettings: async () => ({
      social: {
        audio: { providerOrder: ["aureon", "cloudinary"], importHosts },
      },
    }),
    clock: clock.now,
    log: { error: () => {} },
  });
  const ctx = { auth: { adminUserId: "64b0000000000000000000aa" } };
  return { root, Audio, files, destroyed, library, ctx, clock };
};

test("Audio Library: an upload gets a checked Aureon copy and a signed playback link; the same file twice isn't duplicated", async () => {
  const h = await libraryHarness();
  try {
    const publicId = `aquakart/social-audio/aud_${"1".repeat(32)}`;
    h.files.set(publicId, Buffer.from("ID3 licensed calm track"));
    const first = await h.library.register(
      {
        publicId,
        title: "Calm water",
        category: "calm",
        licenceConfirmed: true,
      },
      h.ctx,
    );
    assert.equal(first.alreadyExists, false);
    assert.equal(first.audio.provider, "aureon");
    assert.deepEqual(first.audio.storage, { aureon: true, cloudinary: true });
    assert.match(
      first.audio.playbackUrl,
      /\/v1\/social\/audio\/[0-9]+\/stream\?exp=\d+&sig=/,
    );
    assert.equal(
      first.audio.url,
      first.audio.playbackUrl,
      "older CRM builds keep playing",
    );
    assert.ok(
      !first.audio.playbackUrl.includes(h.root),
      "disk path never exposed",
    );
    assert.deepEqual(await readdir(h.root), [`aud_${"1".repeat(32)}.mp3`]);

    // Same bytes uploaded again under a new id: existing track, upload removed.
    const again = `aquakart/social-audio/aud_${"2".repeat(32)}`;
    h.files.set(again, Buffer.from("ID3 licensed calm track"));
    const dup = await h.library.register(
      { publicId: again, title: "Calm water 2", licenceConfirmed: true },
      h.ctx,
    );
    assert.equal(dup.alreadyExists, true);
    assert.equal(dup.duplicateOf, first.audio.audioId);
    assert.deepEqual(h.destroyed, [again]);
    assert.equal(h.Audio.rows.length, 1);

    // Licence tick required.
    await assert.rejects(
      h.library.register({ publicId: again, title: "x y" }, h.ctx),
      { code: "LICENCE_REQUIRED" },
    );

    // Signed stream with Range.
    const url = new URL(first.audio.playbackUrl, "https://api.example");
    const opened = await h.library.openStream({
      audioId: first.audio.audioId,
      exp: url.searchParams.get("exp"),
      sig: url.searchParams.get("sig"),
      range: "bytes=0-3",
    });
    assert.equal(opened.status, 206);
    assert.equal(opened.contentType, "audio/mpeg");
    assert.deepEqual([opened.start, opened.end], [0, 3]);
    const chunks = [];
    for await (const chunk of opened.stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), "ID3 ");
    await assert.rejects(
      h.library.openStream({
        audioId: first.audio.audioId,
        exp: "1",
        sig: "x",
      }),
      { code: "STREAM_LINK_INVALID" },
    );

    // Release Cloudinary copies: dry run first, then for real.
    const dry = await h.library.releaseCloudinaryCopies(
      { dryRun: true },
      h.ctx,
    );
    assert.equal(dry.released, 1);
    assert.equal(h.Audio.rows[0].url !== undefined, true);
    const real = await h.library.releaseCloudinaryCopies(
      { dryRun: false },
      h.ctx,
    );
    assert.equal(real.released, 1);
    assert.equal(h.Audio.rows[0].url, undefined);
    assert.ok(h.Audio.rows[0].cloudinaryRemovedAt);
    // Rendering reads the Aureon copy, checked by SHA-256.
    const bytes = await h.library.readFile(h.Audio.rows[0]);
    assert.equal(bytes.toString(), "ID3 licensed calm track");
  } finally {
    await rm(h.root, { recursive: true, force: true });
  }
});

test("Audio Library: without Aureon it keeps working on Cloudinary", async () => {
  const h = await libraryHarness({ aureonOk: false });
  try {
    const publicId = `aquakart/social-audio/aud_${"3".repeat(32)}`;
    h.files.set(publicId, Buffer.from("ID3 another track"));
    const { audio } = await h.library.register(
      { publicId, title: "Promo bed", licenceConfirmed: true },
      h.ctx,
    );
    assert.equal(audio.provider, "cloudinary");
    assert.match(audio.playbackUrl, /^https:\/\/res\.cloudinary\.com\//);
    const health = await h.library.health();
    assert.equal(health.providers[0].ok, false);
    assert.equal(health.library.cloudinaryOnly, 1);
  } finally {
    await rm(h.root, { recursive: true, force: true });
  }
});

test("Audio Library: imports only from allowed https hosts", async () => {
  const none = await libraryHarness();
  const allowed = await libraryHarness({
    importHosts: ["cdn.licensed.example"],
  });
  try {
    await assert.rejects(
      none.library.importFromUrl(
        {
          url: "https://cdn.licensed.example/a.mp3",
          title: "Imported",
          licenceConfirmed: true,
        },
        none.ctx,
      ),
      { code: "IMPORT_HOST_NOT_ALLOWED" },
    );
    await assert.rejects(
      allowed.library.importFromUrl(
        {
          url: "http://cdn.licensed.example/a.mp3",
          title: "Imported",
          licenceConfirmed: true,
        },
        allowed.ctx,
      ),
      { code: "IMPORT_HOST_NOT_ALLOWED" },
    );
    const first = await allowed.library.importFromUrl(
      {
        url: "https://cdn.licensed.example/a.mp3?token=secret",
        title: "Imported",
        licenceConfirmed: true,
      },
      allowed.ctx,
    );
    assert.equal(first.audio.source, "import");
    assert.equal(first.audio.provider, "aureon");
    assert.equal(
      allowed.Audio.rows[0].sourceUrl,
      "https://cdn.licensed.example/a.mp3",
      "query string not kept",
    );
    const second = await allowed.library.importFromUrl(
      {
        url: "https://cdn.licensed.example/a.mp3",
        title: "Imported",
        licenceConfirmed: true,
      },
      allowed.ctx,
    );
    assert.equal(second.alreadyExists, true);
  } finally {
    await rm(none.root, { recursive: true, force: true });
    await rm(allowed.root, { recursive: true, force: true });
  }
});

// --- automatic audio and "waiting for audio" ---------------------------------

test("Silent Reels switched off: an automated Reel waits for audio, then the server picks a track and queues the video", async () => {
  const clock = createClock("2026-12-10T04:00:00.000Z");
  const store = createMemoryStore(clock);
  const track = {
    _id: "64c000000000000000000009",
    title: "Explainer bed",
    category: "educational",
    durationSec: 60,
    sha256: "b".repeat(64),
    status: "active",
  };
  let library = [];
  const used = [];
  const audioLibrary = {
    load: async (id) => {
      const found = library.find((t) => t._id === id);
      if (!found)
        throw Object.assign(new Error("no"), { code: "AUDIO_NOT_FOUND" });
      return found;
    },
    recommend: async () =>
      library.map((t) => ({
        audio: { ...t, audioId: t._id },
        score: 3,
        reasons: ["educational suits the topic"],
      })),
    markUsed: async (id) => used.push(id),
  };
  let kicks = 0;
  const reels = createReelService({
    store,
    audioLibrary,
    renderer: {},
    storage: { destroyVideo: async () => {} },
    fetchImage: async () => Buffer.alloc(0),
    fetchAudio: async () => Buffer.alloc(0),
    kickRender: async () => {
      kicks += 1;
    },
    // An administrator switched silent Reels off (default: on).
    getSettings: async () => ({
      social: { reels: { allowSilentPublish: false } },
    }),
    clock: clock.now,
    log: { log: () => {}, error: () => {} },
  });
  const saved = await store.createSocialPost({
    platforms: ["instagram"],
    title: "Why hard water stains tiles",
    caption: "c",
    status: "draft",
    contentKey: "k1",
    media: {
      imageUrl: "https://res.cloudinary.com/x.png",
      sha256: "c".repeat(64),
    },
    history: [],
  });
  const postId = String(saved._id);
  const ctx = { auth: { clientId: "content-automation", scopes: [] } };
  await reels.saveReel(
    {
      postId,
      config: {
        durationSec: 10,
        effect: "none",
        fadeVideo: false,
        autoAudio: true,
      },
    },
    ctx,
  );
  let post = await store.findSocialPost(postId);
  assert.equal(post.format, "reel");
  assert.equal(post.reel.render.status, "waiting_audio");
  assert.equal(post.reel.autoAudio, true);
  assert.equal(kicks, 0, "nothing to render yet");
  assert.deepEqual(await reels.resumeWaitingForAudio(), { resumed: 0 });

  library = [track];
  assert.deepEqual(await reels.resumeWaitingForAudio(), { resumed: 1 });
  post = await store.findSocialPost(postId);
  assert.equal(post.reel.render.status, "queued");
  assert.equal(post.reel.config.audio.audioId, track._id);
  assert.deepEqual(
    [post.reel.config.audio.startSec, post.reel.config.audio.endSec],
    [6, 16],
  );
  assert.equal(post.reel.config.durationSec, 10);
  assert.equal(post.reel.config.effect, "none");
  assert.deepEqual(used, [track._id]);
  assert.equal(kicks, 1);
  // Rendering a Reel without audio is refused while silent Reels are off.
  const silent = await store.createSocialPost({
    platforms: ["instagram"],
    title: "Silent",
    caption: "c",
    status: "draft",
    contentKey: "k2",
    format: "reel",
    media: {
      imageUrl: "https://res.cloudinary.com/y.png",
      sha256: "d".repeat(64),
    },
    reel: {
      config: {
        durationSec: 10,
        effect: "none",
        background: "blur",
        fadeVideo: false,
        audio: null,
      },
      configHash: "h",
      render: {
        status: "queued",
        configHash: "h",
        attempts: 0,
        queuedAt: clock.now(),
      },
    },
    history: [],
  });
  await reels.renderNext(); // the queued Reel above (fake renderer)
  const result = await reels.renderNext();
  assert.equal(result.code, "AUDIO_REQUIRED");
  assert.equal(
    (await store.findSocialPost(String(silent._id))).reel.render.status,
    "failed",
  );
});

// --- Instagram Story ----------------------------------------------------------

const storyHarness = () => {
  const clock = createClock("2026-12-10T04:00:00.000Z");
  const store = createMemoryStore(clock);
  const calls = [];
  const graph = {
    status: "FINISHED",
    live: [],
    failPublish: null,
    createContainer: async (args) => {
      calls.push(["create", args]);
      return `c${calls.length}`;
    },
    getContainer: async (id) => {
      calls.push(["status", id]);
      return { status_code: graph.status };
    },
    publishContainer: async (id) => {
      calls.push(["publish", id]);
      if (graph.failPublish) throw graph.failPublish;
      return "story-media-1";
    },
    getMedia: async (id) => ({ id, timestamp: "2026-12-10T04:00:05+0000" }),
    recentStories: async () => graph.live,
  };
  const stories = createStoryPublisher({
    store,
    graph,
    clock: clock.now,
    sleep: async () => {},
    log: { error: () => {} },
  });
  const publishedReel = async () =>
    store.createSocialPost({
      platforms: ["instagram"],
      title: "Reel",
      caption: "c",
      status: "published",
      contentKey: `k${Math.random()}`,
      format: "reel",
      reel: { render: { video: { url: "https://res.cloudinary.com/v.mp4" } } },
      history: [],
    });
  return { clock, store, graph, calls, stories, publishedReel };
};

test("Story: the Reel's MP4 is published as a Story and verified; never the Reel again", async () => {
  const h = storyHarness();
  const post = await h.publishedReel();
  const postId = String(post._id);
  await h.stories.queue(postId, { enabled: true });
  await h.stories.queue(postId, { enabled: true }); // idempotent
  const summary = await h.stories.publishDue();
  assert.equal(summary.verified, 1);
  const saved = await h.store.findSocialPost(postId);
  assert.equal(saved.story.state, "verified");
  assert.equal(saved.story.mediaId, "story-media-1");
  assert.deepEqual(h.calls[0], [
    "create",
    { mediaType: "STORIES", videoUrl: "https://res.cloudinary.com/v.mp4" },
  ]);
  assert.ok(
    h.calls.every(
      ([kind, args]) => kind !== "create" || args.mediaType === "STORIES",
    ),
  );
  assert.equal((await h.stories.publishDue()).verified, 0, "nothing left");
});

test("Story: a publish that timed out is reconciled, an unmatched one waits as uncertain", async () => {
  const h = storyHarness();
  const post = await h.publishedReel();
  const postId = String(post._id);
  await h.stories.queue(postId, { enabled: true });
  h.graph.failPublish = Object.assign(new Error("timeout"), {
    code: "META_TIMEOUT",
    retryable: true,
  });
  assert.equal((await h.stories.publishDue()).retrying, 1);
  let saved = await h.store.findSocialPost(postId);
  assert.equal(saved.story.state, "pending");
  assert.ok(saved.story.containerId);

  // Meta did publish it: the container says PUBLISHED; one live Story.
  h.graph.status = "PUBLISHED";
  h.graph.live = [
    {
      id: "live-1",
      timestamp: h.clock.now().toISOString(),
      media_type: "VIDEO",
    },
  ];
  h.clock.advance(10 * 60 * 1000);
  assert.equal((await h.stories.publishDue()).verified, 1);
  saved = await h.store.findSocialPost(postId);
  assert.equal(saved.story.mediaId, "live-1");
  assert.equal(
    h.calls.filter(([k]) => k === "create").length,
    1,
    "no second container",
  );

  // Another post: published container but no matching live Story → uncertain.
  const other = await h.publishedReel();
  const otherId = String(other._id);
  await h.store.updateSocialPost(
    otherId,
    {},
    {
      $set: {
        story: {
          state: "pending",
          attempts: 1,
          nextAttemptAt: h.clock.now(),
          containerId: "old",
          containerCreatedAt: h.clock.now(),
        },
      },
    },
  );
  h.graph.live = [];
  assert.equal((await h.stories.publishDue()).uncertain, 1);
  assert.equal(
    (await h.store.findSocialPost(otherId)).story.state,
    "uncertain",
  );
  // A person retries after checking Instagram: a fresh container is made.
  await h.stories.retry(otherId);
  const retried = await h.store.findSocialPost(otherId);
  assert.equal(retried.story.state, "pending");
  assert.equal(retried.story.containerId, null);
});

test("Story off for a post: skipped", async () => {
  const h = storyHarness();
  const post = await h.publishedReel();
  await h.stories.queue(String(post._id), { enabled: false });
  assert.equal(
    (await h.store.findSocialPost(String(post._id))).story.state,
    "skipped",
  );
});

// --- cleanup safety ------------------------------------------------------------

test("Cleanup: only after every destination is verified; only this post's own temporary files", async () => {
  assert.equal(
    destinationsDone({ status: "approved", format: "image" }),
    false,
  );
  assert.equal(
    destinationsDone({ status: "published", format: "image" }),
    true,
  );
  assert.equal(
    destinationsDone({
      status: "published",
      format: "reel",
      story: { state: "failed" },
    }),
    false,
  );
  assert.equal(
    destinationsDone({
      status: "published",
      format: "reel",
      story: { state: "uncertain" },
    }),
    false,
  );
  assert.equal(
    destinationsDone({
      status: "published",
      format: "reel",
      story: { state: "verified" },
    }),
    true,
  );

  const postId = "64d000000000000000000001";
  const mediaSha = "e".repeat(64);
  const makeCleanup = ({ others = 0, usedByBlog = false }) =>
    createSocialCleanup({
      Post: { countDocuments: async () => others },
      store: {
        blogsUsingImage: async () => usedByBlog,
        socialPostsUsingMedia: async () => false,
      },
    });
  const post = {
    _id: postId,
    status: "published",
    format: "reel",
    origin: { contentJob: "2026-12-10:morning" },
    media: {
      sha256: mediaSha,
      publicId: `Blogs/mcp_${mediaSha.slice(0, 32)}`,
      bytes: 10,
    },
    reel: {
      render: {
        video: {
          publicId: `aquakart/social-reels/reel_${postId}_${"f".repeat(16)}`,
          bytes: 99,
        },
      },
    },
  };
  const ids = (assets) => assets.map((a) => a.publicId);
  const all = ids(await makeCleanup({}).assetsOf(post));
  assert.deepEqual(all, [
    `aquakart/social-reels/reel_${postId}_${"f".repeat(16)}`,
    `aquakart/content/square/${mediaSha.slice(0, 32)}`,
    `aquakart/content/reel-art/${mediaSha.slice(0, 32)}`,
    `aquakart/content/feed/${mediaSha.slice(0, 32)}`,
    `Blogs/mcp_${mediaSha.slice(0, 32)}`,
  ]);
  // The picture is also a blog's banner: only the social copies go.
  assert.ok(
    !ids(await makeCleanup({ usedByBlog: true }).assetsOf(post)).includes(
      `Blogs/mcp_${mediaSha.slice(0, 32)}`,
    ),
  );
  // Another post uses the same picture: only the video goes.
  assert.deepEqual(ids(await makeCleanup({ others: 1 }).assetsOf(post)), [
    `aquakart/social-reels/reel_${postId}_${"f".repeat(16)}`,
  ]);
  // A poster a person uploaded (no automation job) is never deleted.
  assert.deepEqual(
    ids(await makeCleanup({}).assetsOf({ ...post, origin: {} })),
    [`aquakart/social-reels/reel_${postId}_${"f".repeat(16)}`],
  );
  // Another post's video is never in this post's list.
  assert.deepEqual(
    ids(
      await makeCleanup({}).assetsOf({
        ...post,
        origin: {},
        reel: {
          render: {
            video: {
              publicId: `aquakart/social-reels/reel_${"1".repeat(24)}_${"f".repeat(16)}`,
            },
          },
        },
      }),
    ),
    [],
  );
});

test("Cleanup reconciliation: grace period, protected posts, Audio Library never scanned", async () => {
  const now = new Date("2026-12-13T20:30:00Z");
  const old = new Date("2026-11-01T00:00:00Z");
  const destroyed = [];
  const owners = {
    "64d000000000000000000002": {
      status: "approved",
      reel: {
        render: {
          video: {
            publicId: `aquakart/social-reels/reel_64d000000000000000000002_${"a".repeat(16)}`,
          },
        },
      },
    },
  };
  const listed = [];
  const cleanup = createSocialCleanup({
    Post: {
      findById: (id) => ({
        select: () => ({ lean: async () => owners[id] || null }),
      }),
      find: () => ({
        select: () => ({
          lean: async () => [],
          limit: () => ({ lean: async () => [] }),
        }),
      }),
      updateMany: async () => ({ modifiedCount: 0 }),
    },
    store: {},
    media: {
      list: async (prefix) => {
        listed.push(prefix);
        if (prefix !== "aquakart/social-reels/")
          return { items: [], next: null };
        return {
          items: [
            {
              publicId: `aquakart/social-reels/reel_64d000000000000000000002_${"a".repeat(16)}`,
              bytes: 5,
              createdAt: old,
            },
            {
              publicId: `aquakart/social-reels/reel_64d000000000000000000003_${"b".repeat(16)}`,
              bytes: 7,
              createdAt: old,
            },
            {
              publicId: `aquakart/social-reels/reel_64d000000000000000000004_${"c".repeat(16)}`,
              bytes: 9,
              createdAt: now,
            },
          ],
          next: null,
        };
      },
      destroy: async (publicId) => {
        destroyed.push(publicId);
        return "ok";
      },
    },
    getSettings: async () => ({
      social: { cleanup: { enabled: true, dryRun: true, graceDays: 7 } },
    }),
    clock: () => now,
    log: { log: () => {} },
  });
  const dry = await cleanup.reconcile();
  assert.equal(dry.dryRun, true);
  assert.equal(dry.scanned, 3);
  assert.equal(dry.protected, 2, "approved post + newer than grace period");
  assert.deepEqual(
    dry.wouldDelete.map((d) => d.publicId),
    [`aquakart/social-reels/reel_64d000000000000000000003_${"b".repeat(16)}`],
  );
  assert.deepEqual(destroyed, [], "dry run deletes nothing");
  assert.ok(!listed.some((p) => p.includes("social-audio")));
  const real = await cleanup.reconcile({ dryRun: false });
  assert.equal(real.deleted, 1);
  assert.equal(real.bytesRecovered, 7);
  assert.deepEqual(destroyed, [
    `aquakart/social-reels/reel_64d000000000000000000003_${"b".repeat(16)}`,
  ]);
});

// --- Social SEO ------------------------------------------------------------------

test("SEO helpers: hashtags extracted, ranked by relevance/engagement, caption limits", () => {
  assert.deepEqual(
    extractHashtags("Soft water #HardWater #hardwater #ro_system #a"),
    ["hardwater", "ro_system"],
  );
  const tags = topicHashtags("Hard water stains on bathroom tiles", {
    location: "Hyderabad",
  });
  assert.ok(tags.includes("hardwater"));
  assert.ok(tags.includes("hyderabad"));
  const now = new Date("2026-12-10T00:00:00Z");
  const ranked = rankHashtags(
    [
      {
        tag: "hardwater",
        likeCount: 500,
        commentsCount: 20,
        timestamp: "2026-12-05",
        source: "a",
      },
      {
        tag: "hardwater",
        likeCount: 100,
        commentsCount: 5,
        timestamp: "2026-12-01",
        source: "b",
      },
      { tag: "love", likeCount: 10, timestamp: "2025-01-01", source: "a" },
    ],
    { keywords: ["hard", "water"], now },
  );
  assert.equal(ranked[0].tag, "hardwater");
  assert.ok(!ranked.some((r) => r.tag === "love"));
  const { caption, hashtags } = optimizeCaption(
    "Soft water, happy skin. #Aquakart\n#old #tags",
    [{ tag: "hardwater" }, { tag: "aquakart" }, { tag: "softwater" }],
    { max: 5 },
  );
  assert.equal(
    caption,
    "Soft water, happy skin. #Aquakart\n\n#hardwater #softwater",
  );
  assert.deepEqual(hashtags, ["hardwater", "softwater"]);
});

const memoryCache = () => {
  const entries = new Map();
  const queried = new Set();
  return {
    get: async (key) => entries.get(key) || null,
    put: async (key, kind, data) =>
      entries.set(key, { data, fetchedAt: new Date() }),
    hashtagBudget: async () => ({
      used: queried.size,
      left: 30 - queried.size,
      tags: queried,
    }),
    recordHashtagQuery: async (tag) => queried.add(tag),
    similarResearch: async () => null,
    queried,
  };
};

test("SEO research: live Meta data with sources; permission problem falls back to labelled suggestions", async () => {
  const settings = {
    social: {
      seo: {
        enabled: true,
        maxHashtags: 8,
        location: "Hyderabad",
        competitors: [
          { name: "Brand A", username: "brand.a" },
          { name: "No handle", username: "" },
        ],
      },
    },
  };
  const live = createSocialSeo({
    graph: {
      hashtagId: async (tag) => `id-${tag}`,
      hashtagTopMedia: async () => [
        {
          caption: "Hard water fix #hardwater #watersoftener",
          like_count: 300,
          comments_count: 12,
          timestamp: "2026-12-08T10:00:00+0000",
          permalink: "https://www.instagram.com/p/abc/",
          media_type: "VIDEO",
        },
      ],
      businessDiscovery: async (username) => ({
        username,
        media: {
          data: [
            {
              caption: "Hard water damages taps #hardwater #hyderabadhomes",
              like_count: 50,
              comments_count: 3,
              timestamp: "2026-12-07T10:00:00+0000",
              permalink: "https://www.instagram.com/p/def/",
            },
          ],
        },
      }),
    },
    cache: memoryCache(),
    getSettings: async () => settings,
    clock: () => new Date("2026-12-10T04:00:00Z"),
    log: { log: () => {} },
  });
  const research = await live.research({
    topic: "Hard water stains on taps",
    caption: "Stains on your taps? It's hard water.",
  });
  assert.equal(research.source, "meta_api");
  assert.equal(research.status, "ready");
  assert.equal(research.hashtags[0].tag, "hardwater");
  assert.ok(
    research.references.some(
      (r) => r.kind === "competitor" && r.account === "brand.a",
    ),
  );
  assert.ok(
    research.references.every((r) =>
      r.permalink?.startsWith("https://www.instagram.com/"),
    ),
  );
  assert.match(research.suggestedCaption, /#hardwater/);

  const refused = createSocialSeo({
    graph: {
      hashtagId: async () => {
        throw Object.assign(
          new Error("(#10) Application does not have permission"),
          {
            code: "META_REQUEST_REJECTED",
            details: { graphCode: 10 },
          },
        );
      },
      businessDiscovery: async () => {
        throw Object.assign(new Error("(#10) no permission"), {
          code: "META_REQUEST_REJECTED",
        });
      },
    },
    cache: memoryCache(),
    getSettings: async () => settings,
    log: { log: () => {} },
  });
  const fallback = await refused.research({
    topic: "Hard water stains on taps",
    caption: "c",
  });
  assert.equal(fallback.status, "fallback");
  assert.equal(fallback.source, "topic_suggestions");
  assert.ok(fallback.notes.some((n) => /not from live Instagram data/.test(n)));
  assert.ok(fallback.notes.some((n) => /Public Content Access/.test(n)));
  assert.deepEqual(fallback.references, [], "nothing invented");
});

// --- settings and artwork -----------------------------------------------------------

test("Settings: social section defaults validate; bad values are refused", () => {
  const ok = validateSettings(structuredClone(DEFAULT_SETTINGS));
  assert.equal(ok.social.reels.durationSec, 10);
  // V3 M1: silent Reels on by default, silent AAC track, Standard profile.
  assert.equal(ok.social.reels.allowSilentPublish, true);
  assert.equal(ok.social.reels.silentTrack, "aac");
  assert.equal(ok.social.reels.profile, "standard");
  assert.equal(ok.social.cleanup.dryRun, true);
  const bad = structuredClone(DEFAULT_SETTINGS);
  bad.social.audio.providerOrder = ["aureon", "aureon"];
  bad.social.seo.competitors = [{ name: "X Y", username: "bad name!" }];
  assert.throws(() => validateSettings(bad), /providerOrder|username/);
});

test("Reel artwork is 1080x1920 with the logo inside the safe area", async () => {
  const photo = await sharp({
    create: { width: 1024, height: 1536, channels: 3, background: "#1e78c8" },
  })
    .png()
    .toBuffer();
  const logo = await sharp({
    create: {
      width: 400,
      height: 120,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  const out = await renderPhotoSquare({
    photo,
    logo,
    eyebrow: "Hard water",
    headline: "Why your tiles keep getting white stains",
    subline: "A softener fixes it at the source",
    widthPercent: 16,
    clearSpaceRatio: 0.25,
    frame: PHOTO_FRAMES.reel,
  });
  assert.deepEqual([out.width, out.height], [1080, 1920]);
  assert.equal(out.layout.frame, "reel");
  assert.ok(out.layout.logo.y >= 1920 * 0.125, "below the profile row");
  for (const box of out.layout.text)
    assert.ok(box.y + box.height <= 1920 * 0.8, "above the caption area");
});

void Readable;

// --- "Also post to the Story" for picture posts ---------------------------------

test("Story tick: a picture post's image is posted as a Story and reconciled as IMAGE", async () => {
  const h = storyHarness();
  const post = await h.store.createSocialPost({
    platforms: ["instagram"],
    title: "Picture",
    caption: "c",
    status: "published",
    contentKey: `k${Math.random()}`,
    format: "image",
    media: { imageUrl: "https://res.cloudinary.com/p.jpg" },
    history: [],
  });
  const postId = String(post._id);
  await h.stories.queue(postId, { enabled: true });
  assert.equal((await h.stories.publishDue()).verified, 1);
  assert.deepEqual(h.calls[0], [
    "create",
    { mediaType: "STORIES", imageUrl: "https://res.cloudinary.com/p.jpg" },
  ]);
  // cleanup waits for a picture post's Story too
  assert.equal(
    destinationsDone({
      status: "published",
      format: "image",
      story: { state: "pending" },
    }),
    false,
  );
  assert.equal(
    destinationsDone({
      status: "published",
      format: "image",
      story: { state: "verified" },
    }),
    true,
  );

  // a timed-out picture Story is matched against live IMAGE Stories only
  const other = await h.store.createSocialPost({
    platforms: ["instagram"],
    title: "Picture 2",
    caption: "c",
    status: "published",
    contentKey: `k${Math.random()}`,
    format: "image",
    media: { imageUrl: "https://res.cloudinary.com/p2.jpg" },
    history: [],
  });
  const otherId = String(other._id);
  await h.store.updateSocialPost(
    otherId,
    {},
    {
      $set: {
        story: {
          state: "pending",
          attempts: 1,
          nextAttemptAt: h.clock.now(),
          containerId: "old",
          containerCreatedAt: h.clock.now(),
        },
      },
    },
  );
  h.graph.status = "PUBLISHED";
  h.graph.live = [
    { id: "vid", timestamp: h.clock.now().toISOString(), media_type: "VIDEO" },
    { id: "img", timestamp: h.clock.now().toISOString(), media_type: "IMAGE" },
  ];
  assert.equal((await h.stories.publishDue()).verified, 1);
  assert.equal((await h.store.findSocialPost(otherId)).story.mediaId, "img");
});

test("Story tick: a picture post without a stored picture fails clearly", async () => {
  const h = storyHarness();
  const post = await h.store.createSocialPost({
    platforms: ["instagram"],
    title: "No picture",
    caption: "c",
    status: "published",
    contentKey: `k${Math.random()}`,
    format: "image",
    history: [],
  });
  await h.stories.queue(String(post._id), { enabled: true });
  await h.stories.publishDue();
  const saved = await h.store.findSocialPost(String(post._id));
  assert.equal(saved.story.lastError?.code, "STORY_IMAGE_MISSING");
  assert.equal(h.calls.length, 0, "nothing sent to Instagram");
});

test("Story tick: the post's choice wins over the setting", async () => {
  const { storyWanted } = await import("../src/social/views.js");
  const on = { social: { reels: { publishStory: true } } };
  const off = { social: { reels: { publishStory: false } } };
  assert.equal(storyWanted({ storyOnPublish: null }, on), true);
  assert.equal(storyWanted({}, off), false);
  assert.equal(storyWanted({ storyOnPublish: true }, off), true);
  assert.equal(storyWanted({ storyOnPublish: false }, on), false);
  assert.equal(storyWanted({}, {}), true);
});
