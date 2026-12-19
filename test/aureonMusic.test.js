import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { createInstagramTools } from "../src/services/mcp/instagramTools.js";
import { createSocialTools } from "../src/services/mcp/socialTools.js";
import {
  AUREON_SECRETS,
  createAureonMusic,
  renderKeyFor,
} from "../src/social/audio/aureonMusic.js";
import { aureonStatus, testAureon } from "../src/content/providers/aureon.js";
import {
  createReelMusic,
  normalizeMusic,
  recommendBrief,
} from "../src/social/reels/music.js";
import {
  ENCODING_PROFILES,
  normalizeReelConfig,
  reelConfigHash,
} from "../src/social/reels/settings.js";
import { createReelService } from "../src/social/reels/reels.js";
import { reelView } from "../src/social/views.js";
import { trackView } from "../src/controllers/crm/aureonMusic.js";
import {
  DEFAULT_SETTINGS,
  SECRETS,
  validateSettings,
} from "../src/content/settings.js";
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

// Aureon Music integration: the REST client (auth headers, errors, retries,
// downloads), the Reel music step (recommend → video-mode mix → poll →
// download → our checks → release) and the silent fallback in the Reel
// render. Aureon is a fake fetch here: no network, nothing paid, nothing
// published.

const BASE = "https://music.example.test/api/v1/music";
const KEY = "amk_testkey_0123456789abcdef";
const CF_ID = "cf-client-id.access";
const CF_SECRET = "cf-client-secret-0123456789";

const secretsWith = (overrides = {}) => {
  const values = {
    [AUREON_SECRETS.baseUrl]: BASE,
    [AUREON_SECRETS.apiKey]: KEY,
    [AUREON_SECRETS.cfClientId]: CF_ID,
    [AUREON_SECRETS.cfClientSecret]: CF_SECRET,
    [AUREON_SECRETS.timeoutSec]: "30",
    ...overrides,
  };
  return async (name) => values[name] ?? null;
};

const TRACK = {
  id: "trk_calm01",
  title: "Clear Morning",
  artist: "Studio A",
  provider: "library",
  provider_track_id: null,
  source_url: null,
  licence: {
    name: "Commercial licence",
    url: null,
    status: "active",
    commercial_use: true,
    attribution_required: false,
    attribution_text: null,
    expires_at: null,
    evidence: {},
    eligible_for_commercial_use: true,
    problems: [],
  },
  instrumental: true,
  genre: "ambient",
  moods: ["calm"],
  categories: ["nature-water"],
  tags: [],
  bpm: 90,
  energy: 0.4,
  loudness_db: -14,
  duration_ms: 120000,
  audio_format: "mp3",
  codec: "mp3",
  bitrate_kbps: 320,
  sample_rate: 48000,
  channels: 2,
  size_bytes: 1,
  sha256: "f".repeat(64),
  segments: [],
  status: "ready",
  status_reason: null,
  visibility: "shared",
  owned_by_you: false,
  preview_url: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};
const UNCLEARED = {
  ...TRACK,
  id: "trk_nolicence",
  licence: { ...TRACK.licence, eligible_for_commercial_use: false },
};
const MIXED = Buffer.from("mixed-mp4-bytes-with-music");
const sha = (b) => createHash("sha256").update(b).digest("hex");

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

// A fake Aureon server: routes by method and path, records every call.
const fakeAureon = (behaviour = {}) => {
  const calls = [];
  const state = { polls: 0, deleted: [], renders: [] };
  const job = (status) => ({
    id: "job_0001",
    status,
    progress: status === "succeeded" ? 100 : 40,
    attempts: 1,
    max_attempts: 2,
    cancel_requested: false,
    mode: "video",
    track_id: TRACK.id,
    error_code: status === "failed" ? "render_failed" : null,
    error: null,
    output:
      status === "succeeded"
        ? {
            url:
              behaviour.outputUrl ||
              `/api/v1/music/renders/job_0001/file?exp=1&sig=x`,
            url_expires_at: null,
            size_bytes: MIXED.length,
            sha256: behaviour.badSha ? "0".repeat(64) : sha(MIXED),
            probe: null,
          }
        : null,
    delivery: {},
    external_ref: null,
    created_at: "2026-12-20T00:00:00Z",
    started_at: null,
    finished_at: null,
    expires_at: null,
  });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace("/api/v1/music", "");
    const method = init.method || "GET";
    calls.push({
      method,
      path,
      url,
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (behaviour.network) throw new TypeError("fetch failed");
    if (behaviour.timeout) {
      const e = new Error("timed out");
      e.name = "TimeoutError";
      throw e;
    }
    if (behaviour.cloudflare)
      return new Response("<html>Cloudflare Access</html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    if (path.startsWith("/renders/")) {
      if (behaviour.downloadFails)
        return json(404, {
          detail: { code: "not_available", message: "gone" },
        });
      return new Response(MIXED, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(MIXED.length),
        },
      });
    }
    if (
      init.headers?.Authorization !== `Bearer ${KEY}` ||
      behaviour.unauthorized
    )
      return json(401, {
        detail: { code: "unauthorized", message: "bad key" },
      });
    if (behaviour.rateLimitOnce && !state.limited && path === "/recommend") {
      state.limited = true;
      return json(
        429,
        { detail: { code: "rate_limited", message: "slow down" } },
        { "retry-after": "1" },
      );
    }
    if (behaviour.unavailable)
      return json(503, { detail: { code: "music_disabled", message: "off" } });
    if (path === "/health")
      return json(200, {
        status: "ok",
        enabled: true,
        database: true,
        storage: {},
        worker: { alive: true },
        queue: { queued: 0 },
      });
    if (path === "/tracks" && method === "GET")
      return json(200, { items: [TRACK], total: 42, page: 1, page_size: 1 });
    if (path === "/categories")
      return json(200, {
        items: [
          { id: "nature-water", label: "Nature & water", track_count: 12 },
        ],
      });
    if (path === `/tracks/${TRACK.id}`) return json(200, TRACK);
    if (path === `/tracks/${UNCLEARED.id}`) return json(200, UNCLEARED);
    if (path === "/recommend") {
      if (behaviour.noTrack)
        return json(200, {
          items: [],
          inferred_categories: [],
          inferred_moods: [],
          strategy: "deterministic",
          excluded_recent: 0,
        });
      return json(200, {
        items: [
          {
            rank: 1,
            score: 0.4,
            track: UNCLEARED,
            segment: {
              start_ms: 0,
              end_ms: 10000,
              duration_ms: 10000,
              score: 0.5,
              label: "intro",
            },
            reasons: ["x"],
          },
          {
            rank: 2,
            score: 0.9,
            track: TRACK,
            segment: {
              start_ms: 12500,
              end_ms: 22500,
              duration_ms: 10000,
              score: 0.9,
              label: "build",
            },
            reasons: ["calm, water"],
          },
        ],
        inferred_categories: ["nature-water"],
        inferred_moods: ["calm"],
        strategy: "deterministic",
        excluded_recent: 0,
      });
    }
    if (path === "/render") {
      state.renders.push(JSON.parse(init.body));
      if (behaviour.hostNotAllowed)
        return json(422, {
          detail: {
            code: "host_not_allowed",
            message: "res.cloudinary.com is not allowed",
          },
        });
      return json(202, { job: job("queued"), created: true });
    }
    if (path === "/jobs/job_0001" && method === "GET") {
      state.polls += 1;
      if (behaviour.stuck) return json(200, job("running"));
      if (behaviour.jobFails) return json(200, job("failed"));
      return json(200, job(state.polls < 3 ? "running" : "succeeded"));
    }
    if (path === "/jobs/job_0001" && method === "DELETE") {
      state.deleted.push("job_0001");
      return json(200, job("expired"));
    }
    return json(404, { detail: { code: "not_found", message: path } });
  };
  return { fetchImpl, calls, state };
};

const clientFor = (aureon, secrets = secretsWith()) =>
  createAureonMusic({
    getSecret: secrets,
    fetchImpl: aureon.fetchImpl,
    sleep: async () => {},
  });

// --- client -----------------------------------------------------------------

test("Client: Bearer key and Cloudflare service token on every call; never in errors", async () => {
  const aureon = fakeAureon();
  const client = clientFor(aureon);
  const health = await client.health();
  assert.equal(health.status, "ok");
  const [call] = aureon.calls;
  assert.equal(call.url, `${BASE}/health`);
  assert.equal(call.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(call.headers["CF-Access-Client-Id"], CF_ID);
  assert.equal(call.headers["CF-Access-Client-Secret"], CF_SECRET);

  const refused = clientFor(fakeAureon({ unauthorized: true }));
  await assert.rejects(refused.tracks(), (error) => {
    assert.equal(error.code, "AUTH");
    assert.equal(error.status, 401);
    assert.equal(error.aureonCode, "unauthorized");
    assert.equal(error.retryable, false);
    assert.ok(!error.message.includes(KEY));
    return true;
  });
  // Without the optional service token no CF headers are sent.
  const plain = fakeAureon();
  await clientFor(
    plain,
    secretsWith({ [AUREON_SECRETS.cfClientId]: null }),
  ).health();
  assert.equal(plain.calls[0].headers["CF-Access-Client-Id"], undefined);
});

test("Client: not configured, Cloudflare Access page, 503, timeout and network errors", async () => {
  const none = createAureonMusic({ getSecret: async () => null });
  await assert.rejects(none.health(), { code: "NOT_CONFIGURED" });
  assert.equal((await none.configured()).configured, false);
  // http:// is never accepted as the base URL.
  const insecure = createAureonMusic({
    getSecret: secretsWith({
      [AUREON_SECRETS.baseUrl]: "http://music.example.test",
    }),
  });
  await assert.rejects(insecure.health(), { code: "NOT_CONFIGURED" });

  await assert.rejects(
    clientFor(fakeAureon({ cloudflare: true })).health(),
    (e) => e.code === "FORBIDDEN" && e.aureonCode === "cloudflare_access",
  );
  await assert.rejects(
    clientFor(fakeAureon({ unavailable: true })).health(),
    (e) => e.code === "UNAVAILABLE" && e.retryable === true,
  );
  await assert.rejects(clientFor(fakeAureon({ timeout: true })).health(), {
    code: "TIMEOUT",
  });
  await assert.rejects(clientFor(fakeAureon({ network: true })).health(), {
    code: "NETWORK",
  });
});

test("Client: 429 on recommend waits and retries; render sends the Idempotency-Key header", async () => {
  const aureon = fakeAureon({ rateLimitOnce: true });
  const client = clientFor(aureon);
  const answer = await client.recommend({ title: "x", limit: 2 });
  assert.equal(answer.items.length, 2);
  assert.equal(aureon.calls.filter((c) => c.path === "/recommend").length, 2);
  await client.render({ idempotency_key: "aq-reel:abc:def", mode: "video" });
  const render = aureon.calls.find((c) => c.path === "/render");
  assert.equal(render.headers["Idempotency-Key"], "aq-reel:abc:def");
  assert.throws(
    () => client.render({ idempotency_key: "bad key!", mode: "video" }),
    {
      code: "INVALID",
    },
  );
  // Keys stay inside Aureon's 8-128 [A-Za-z0-9._:-].
  const long = renderKeyFor("aq-reel", "x".repeat(200), "y");
  assert.ok(long.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(long));
});

test("Client: downloads only from Aureon's origin and checks size and SHA-256", async () => {
  const client = clientFor(fakeAureon());
  const output = {
    url: "/api/v1/music/renders/job_0001/file?exp=1&sig=x",
    size_bytes: MIXED.length,
    sha256: sha(MIXED),
  };
  const { buffer } = await client.download(output);
  assert.deepEqual(buffer, MIXED);
  await assert.rejects(
    client.download({ ...output, url: "https://evil.example/file.mp4" }),
    { code: "OUTPUT_INVALID" },
  );
  await assert.rejects(client.download({ ...output, sha256: "0".repeat(64) }), {
    code: "OUTPUT_INVALID",
  });
});

test("Test connection: health and the cleared track count; failures are plain results", async () => {
  const ok = await aureonStatus(clientFor(fakeAureon()));
  assert.equal(ok.ok, true);
  assert.equal(ok.trackCount, 42);
  assert.equal(ok.cloudflareAccess, true);
  const bad = await aureonStatus(clientFor(fakeAureon({ unauthorized: true })));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "AUTH");
  const result = await testAureon({
    getSecret: secretsWith(),
    fetchImpl: fakeAureon().fetchImpl,
  });
  assert.equal(result.provider, "aureon");
  assert.equal(result.ok, true);
  assert.ok(!JSON.stringify(result).includes(KEY));
  const missing = await testAureon({ getSecret: async () => null });
  assert.equal(missing.ok, false);
  assert.equal(missing.detail.code, "NOT_CONFIGURED");
});

test("Settings: Aureon secrets are write-only entries; music settings validate", () => {
  assert.equal(SECRETS.aureon_music_api_key.secret, true);
  assert.equal(SECRETS.aureon_music_api_key.envKey, "AUREON_MUSIC_API_KEY");
  assert.equal(SECRETS.aureon_music_base_url.envKey, "AUREON_MUSIC_BASE_URL");
  assert.equal(SECRETS.aureon_music_cf_client_secret.secret, true);
  assert.notEqual(SECRETS.aureon_music_api_key.validate("sk-wrong"), true);
  assert.equal(SECRETS.aureon_music_timeout_seconds.validate("30"), true);
  assert.notEqual(SECRETS.aureon_music_timeout_seconds.validate("900"), true);
  const settings = validateSettings(structuredClone(DEFAULT_SETTINGS));
  assert.deepEqual(settings.social.music, {
    provider: "aureon",
    autoSelect: true,
    silentFallback: true,
    renderWaitSec: 300,
    volume: 1,
    brandTone: "premium, calm, trustworthy",
  });
  assert.throws(() =>
    validateSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      social: {
        ...structuredClone(DEFAULT_SETTINGS.social),
        music: { ...DEFAULT_SETTINGS.social.music, provider: "spotify" },
      },
    }),
  );
});

test("Track view for the CRM: licence and preview link, no hashes or storage details", () => {
  const view = trackView(TRACK, (id) => `https://api.test/preview/${id}`);
  assert.equal(view.trackId, TRACK.id);
  assert.equal(view.usable, true);
  assert.equal(view.licence.eligible, true);
  assert.equal(view.previewUrl, `https://api.test/preview/${TRACK.id}`);
  assert.equal(view.sha256, undefined);
  assert.equal(trackView(UNCLEARED).usable, false);
});

// --- Reel music step --------------------------------------------------------

const VIDEO = {
  url: "https://res.cloudinary.com/demo/video/upload/social-reels/reel_p1.mp4",
  sha256: "c".repeat(64),
  durationSec: 10,
};
const POST = {
  _id: "p1",
  title: "Softener",
  caption: "Soft water at home",
  campaign: { topic: "Do softeners need power?" },
};
const goodInspect = async () => ({
  problems: [],
  summary: {
    durationSec: 10,
    hasAudio: true,
    audioCodec: "aac",
    width: 1080,
    height: 1920,
  },
});

const mixWith = (
  aureon,
  {
    inspect = goodInspect,
    music = normalizeMusic({ selection: "automatic" }),
    waitSec = 300,
  } = {},
) => {
  let t = 0;
  const musicStep = createReelMusic({
    client: clientFor(aureon),
    inspect,
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
    log: { error: () => {} },
  });
  return musicStep.mix({
    postId: "p1",
    hash: "h".repeat(64),
    post: POST,
    video: VIDEO,
    music,
    profile: ENCODING_PROFILES.standard,
    waitSec,
    brandTone: "premium, calm",
  });
};

test("Mix: recommend → video-mode render of the silent Reel → poll → download → checks", async () => {
  const aureon = fakeAureon();
  const result = await mixWith(aureon);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.buffer, MIXED);
  assert.equal(result.track.trackId, TRACK.id); // the uncleared #1 is skipped
  assert.equal(result.startSec, 12.5); // Aureon's recommended segment
  const brief = aureon.calls.find((c) => c.path === "/recommend").body;
  assert.equal(brief.title, "Do softeners need power?");
  assert.equal(brief.target_duration_seconds, 10);
  assert.equal(brief.commercial_only, true);
  assert.equal(brief.instrumental_only, true);
  const [render] = aureon.state.renders;
  assert.equal(render.mode, "video");
  assert.deepEqual(render.video, { url: VIDEO.url, duration_seconds: 10 });
  assert.equal(render.music.track_id, TRACK.id);
  assert.equal(render.music.start_seconds, 12.5);
  assert.equal(render.music.mix_with_source, false);
  assert.equal(render.output.width, 1080);
  assert.equal(render.output.height, 1920);
  assert.equal(render.output.fps, 30);
  assert.equal(render.output.duration_seconds, 10);
  assert.equal(render.commercial, true);
  assert.equal(render.external_ref, "social-post:p1");
  assert.match(render.idempotency_key, /^aq-reel:p1:h{16}:c{16}:trk_calm01$/);
  // Released by the caller once the file is stored, not here.
  assert.deepEqual(aureon.state.deleted, []);
});

test("Mix: a person's track is checked and used with its own start", async () => {
  const aureon = fakeAureon();
  const result = await mixWith(aureon, {
    music: normalizeMusic({
      selection: "manual",
      trackId: TRACK.id,
      startSec: 30,
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(
    aureon.calls.some((c) => c.path === "/recommend"),
    false,
  );
  assert.equal(aureon.state.renders[0].music.start_seconds, 30);
  const refused = await mixWith(fakeAureon(), {
    music: normalizeMusic({ selection: "manual", trackId: UNCLEARED.id }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "MUSIC_NOT_ELIGIBLE");
});

test("Mix fails safe: no track, bad key, host refused, failed job, timeout, bad file", async () => {
  const noTrack = await mixWith(fakeAureon({ noTrack: true }));
  assert.equal(noTrack.ok, false);
  assert.equal(noTrack.code, "MUSIC_NO_TRACK");
  assert.equal(noTrack.step, "recommend");

  const auth = await mixWith(fakeAureon({ unauthorized: true }));
  assert.equal(auth.ok, false);
  assert.equal(auth.code, "AUTH");

  const host = await mixWith(fakeAureon({ hostNotAllowed: true }));
  assert.equal(host.ok, false);
  assert.equal(host.aureonCode, "host_not_allowed");

  const failedJob = fakeAureon({ jobFails: true });
  const failed = await mixWith(failedJob);
  assert.equal(failed.code, "MUSIC_RENDER_FAILED");
  assert.deepEqual(failedJob.state.deleted, ["job_0001"]);

  const stuckJob = fakeAureon({ stuck: true });
  const stuck = await mixWith(stuckJob, { waitSec: 60 });
  assert.equal(stuck.code, "MUSIC_TIMEOUT");
  assert.deepEqual(stuckJob.state.deleted, ["job_0001"]); // cancelled

  const badShaJob = fakeAureon({ badSha: true });
  const badSha = await mixWith(badShaJob);
  assert.equal(badSha.code, "OUTPUT_INVALID");
  assert.deepEqual(badShaJob.state.deleted, ["job_0001"]);

  const invalidJob = fakeAureon();
  const invalid = await mixWith(invalidJob, {
    inspect: async () => ({
      problems: ["Video is 720x1280, not 1080x1920"],
      summary: {},
    }),
  });
  assert.equal(invalid.code, "MUSIC_OUTPUT_INVALID");
  assert.deepEqual(invalid.problems, ["Video is 720x1280, not 1080x1920"]);
  assert.deepEqual(invalidJob.state.deleted, ["job_0001"]);
});

test("Reel config: music is validated and part of the hash; older hashes are unchanged", () => {
  const plain = normalizeReelConfig({ durationSec: 10 });
  assert.equal(plain.music, null);
  const auto = normalizeReelConfig({
    durationSec: 10,
    music: { selection: "automatic" },
  });
  assert.equal(auto.music.selection, "automatic");
  assert.notEqual(
    reelConfigHash(auto, { imageSha: "a" }),
    reelConfigHash(plain, { imageSha: "a" }),
  );
  // Title/artist are display only.
  const a = normalizeReelConfig({
    music: { selection: "manual", trackId: "t1", title: "A" },
  });
  const b = normalizeReelConfig({
    music: { selection: "manual", trackId: "t1", title: "B" },
  });
  assert.equal(
    reelConfigHash(a, { imageSha: "x" }),
    reelConfigHash(b, { imageSha: "x" }),
  );
  assert.throws(() => normalizeReelConfig({ music: { selection: "manual" } }), {
    code: "VALIDATION_FAILED",
  });
  assert.throws(() => normalizeMusic({ selection: "manual", trackId: "../x" }));
  const brief = recommendBrief(
    { title: "T", caption: "c".repeat(3000) },
    { durationSec: 12, mood: "calm" },
  );
  assert.equal(brief.caption.length, 2200);
  assert.equal(brief.mood, "calm");
});

// --- the Reel render with Aureon --------------------------------------------

const STAFF = ctxFor([], {
  clientId: "crm",
  adminUserId: "64b0000000000000000000aa",
});
const SOCIAL = ctxFor(["social:read", "social:write", "blog:upload"]);
const mp4Like = (seed) =>
  Buffer.concat([Buffer.from("ftypisom"), Buffer.from(String(seed))]);

const setup = ({
  music: musicSettings = {},
  aureon = fakeAureon(),
  configured = true,
  inspect = goodInspect,
} = {}) => {
  const clock = createClock("2026-12-20T04:00:00.000Z");
  const store = createMemoryStore(clock);
  const uploader = createFakeUploader();
  const graph = createFakeGraph(clock);
  const config = testConfig();
  const runOperation = runnerFor(store, clock);
  const audit = async () => {};
  const log = { log: () => {}, error: () => {}, warn: () => {} };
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
    render: async ({ config: c, comment, profile }) => {
      renders.push(c);
      return {
        buffer: mp4Like(comment),
        summary: {
          profile,
          durationSec: c.durationSec,
          width: 1080,
          height: 1920,
          fps: 30,
          videoCodec: "h264",
          audioCodec: c.silentTrack !== "none" ? "aac" : null,
          hasAudio: c.silentTrack !== "none",
        },
      };
    },
  };
  const uploads = [];
  const destroyed = [];
  const storage = {
    uploadVideo: async (buffer, { publicId }) => {
      uploads.push({ publicId, buffer });
      return {
        publicId,
        url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp4`,
      };
    },
    destroyVideo: async (publicId) => {
      destroyed.push(publicId);
      return { result: "ok" };
    },
  };
  const state = {
    settings: {
      social: {
        reels: {},
        music: { ...DEFAULT_SETTINGS.social.music, ...musicSettings },
      },
    },
  };
  let t = 0;
  const reels = createReelService({
    store,
    audioLibrary: {
      load: async () => {
        throw Object.assign(new Error("no"), { code: "AUDIO_NOT_FOUND" });
      },
      recommend: async () => [],
      markUsed: async () => {},
    },
    renderer,
    storage,
    fetchImage: async () => pngOf(1080, 1080, "img"),
    fetchAudio: async () => Buffer.from(""),
    getSettings: async () => state.settings,
    clock: clock.now,
    log,
    music: createReelMusic({
      client: clientFor(aureon),
      inspect,
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      log,
    }),
    aureonConfigured: async () => configured,
  });
  const newPost = async () => {
    const digest = createHash("sha256").update(randomBytes(16)).digest("hex");
    const media = await store.createMedia({
      sha256: digest,
      publicId: `Blogs/mcp_${digest.slice(0, 32)}`,
      secureUrl: `https://res.cloudinary.com/demo/image/upload/Blogs/mcp_${digest.slice(0, 32)}.png`,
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
        title: "Softener power use",
        caption: "Soft water at home #Aquakart",
        altText: "A softener",
      },
      SOCIAL,
    );
    return post.postId;
  };
  return {
    reels,
    store,
    renders,
    uploads,
    destroyed,
    aureon,
    newPost,
    raw: (id) => store.findSocialPost(id),
    social,
  };
};

test("Automatic Reel: silent render, Aureon mixes music in, the mixed MP4 replaces it, Aureon's copy is released", async () => {
  const s = setup();
  const postId = await s.newPost();
  await s.reels.saveReel(
    { postId, config: { audioMode: "automatic", durationSec: 10 } },
    STAFF,
  );
  let post = await s.raw(postId);
  assert.equal(post.reel.config.music.selection, "automatic");
  assert.equal(post.reel.config.audio, null);
  assert.equal(post.reel.render.status, "queued");

  const result = await s.reels.renderNext();
  assert.equal(result.rendered, 1);
  // Our renderer made the silent video (pictures and animation unchanged).
  assert.equal(s.renders.length, 1);
  assert.equal(s.renders[0].audio, null);
  post = await s.raw(postId);
  assert.equal(post.reel.render.status, "ready");
  assert.equal(post.reel.render.music.state, "mixed");
  assert.equal(post.reel.render.music.track.trackId, TRACK.id);
  assert.equal(post.reel.render.video.sha256, sha(MIXED));
  assert.match(post.reel.render.video.publicId, /_m$/);
  // Silent upload deleted after the mixed one was stored; Aureon released.
  assert.equal(s.uploads.length, 2);
  assert.deepEqual(s.destroyed, [s.uploads[0].publicId]);
  assert.deepEqual(s.aureon.state.deleted, ["job_0001"]);
  // The render asked Aureon to fetch exactly the stored silent video.
  assert.equal(
    s.aureon.state.renders[0].video.url,
    `https://res.cloudinary.com/demo/video/upload/${s.uploads[0].publicId}.mp4`,
  );
  const view = reelView(post);
  assert.equal(view.render.music.state, "mixed");
  assert.equal(view.ready, true);
});

test("Aureon down or without a track: the silent Reel is used and the reason is kept", async () => {
  for (const behaviour of [
    { unavailable: true },
    { noTrack: true },
    { jobFails: true },
    { unauthorized: true },
  ]) {
    const s = setup({ aureon: fakeAureon(behaviour) });
    const postId = await s.newPost();
    await s.reels.saveReel(
      { postId, config: { audioMode: "automatic" } },
      STAFF,
    );
    const result = await s.reels.renderNext();
    assert.equal(result.rendered, 1, JSON.stringify(behaviour));
    const post = await s.raw(postId);
    assert.equal(post.reel.render.status, "ready");
    assert.equal(post.reel.render.music.state, "silent");
    assert.ok(post.reel.render.music.message);
    // The silent video stays; nothing of it was deleted.
    assert.equal(s.uploads.length, 1);
    assert.deepEqual(s.destroyed, []);
    assert.equal(post.reel.render.video.publicId, s.uploads[0].publicId);
  }
});

test("Silent fallback off: the render fails with the reason instead (Render again retries)", async () => {
  const s = setup({
    music: { silentFallback: false },
    aureon: fakeAureon({ noTrack: true }),
  });
  const postId = await s.newPost();
  await s.reels.saveReel({ postId, config: { audioMode: "automatic" } }, STAFF);
  const result = await s.reels.renderNext();
  assert.equal(result.code, "MUSIC_UNAVAILABLE");
  const post = await s.raw(postId);
  assert.equal(post.reel.render.status, "failed");
  assert.match(post.reel.render.error.message, /no suitable licensed track/i);
  assert.deepEqual(s.destroyed, [s.uploads[0].publicId]);
});

test("Provider choice: Library setting, Aureon not set up, automatic music off, silent mode", async () => {
  // Settings say the Audio Library: no Aureon music.
  const lib = setup({ music: { provider: "library" } });
  let postId = await lib.newPost();
  await lib.reels.saveReel(
    { postId, config: { audioMode: "automatic" } },
    STAFF,
  );
  assert.equal((await lib.raw(postId)).reel.config.music, null);

  // No base URL/key stored: the Audio Library behaviour, Aureon never called.
  const off = setup({ configured: false });
  postId = await off.newPost();
  await off.reels.saveReel(
    { postId, config: { audioMode: "automatic" } },
    STAFF,
  );
  await off.reels.renderNext();
  assert.equal((await off.raw(postId)).reel.config.music, null);
  assert.equal(off.aureon.calls.length, 0);

  // Automatic selection off: silent, with a note.
  const manualOnly = setup({ music: { autoSelect: false } });
  postId = await manualOnly.newPost();
  await manualOnly.reels.saveReel(
    { postId, config: { audioMode: "automatic" } },
    STAFF,
  );
  const post = await manualOnly.raw(postId);
  assert.equal(post.reel.config.music, null);
  assert.match(post.reel.audioNote, /switched off/);

  // "No audio": never music.
  const silent = setup();
  postId = await silent.newPost();
  await silent.reels.saveReel(
    {
      postId,
      config: { audioMode: "none", music: { selection: "automatic" } },
    },
    STAFF,
  );
  assert.equal((await silent.raw(postId)).reel.config.music, null);
});

test("Manual Aureon pick from the CRM; refused when Aureon isn't set up", async () => {
  const s = setup();
  const postId = await s.newPost();
  await s.reels.saveReel(
    {
      postId,
      config: {
        audioMode: "manual",
        music: { trackId: TRACK.id, startSec: 20, title: "Clear Morning" },
      },
    },
    STAFF,
  );
  const saved = await s.raw(postId);
  assert.equal(saved.reel.config.music.selection, "manual");
  assert.equal(saved.reel.config.music.trackId, TRACK.id);
  await s.reels.renderNext();
  assert.equal((await s.raw(postId)).reel.render.music.state, "mixed");
  assert.equal(s.aureon.state.renders[0].music.start_seconds, 20);

  const off = setup({ configured: false });
  const other = await off.newPost();
  await assert.rejects(
    off.reels.saveReel(
      {
        postId: other,
        config: { audioMode: "manual", music: { trackId: TRACK.id } },
      },
      STAFF,
    ),
    { code: "AUREON_NOT_CONFIGURED" },
  );
});

test("Approval waits for the final video; music never changes an approved post", async () => {
  const s = setup();
  const postId = await s.newPost();
  await s.reels.saveReel({ postId, config: { audioMode: "automatic" } }, STAFF);
  // Before the render the video isn't ready, so it can't be approved yet.
  await assert.rejects(
    s.social.reviewSocialPost(
      { postId, decision: "approved", note: "ok" },
      STAFF,
    ),
  );
  await s.reels.renderNext();
  await s.social.reviewSocialPost(
    { postId, decision: "approved", note: "ok" },
    STAFF,
  );
  const post = await s.raw(postId);
  assert.equal(post.status, "approved");
  assert.equal(post.reel.render.music.state, "mixed");
  // A second render pass has nothing to do.
  assert.equal((await s.reels.renderNext()).rendered, 0);
  assert.equal(s.aureon.state.renders.length, 1);
});

// --- signed preview proxy ---------------------------------------------------

test("Preview proxy: signed link only; Range passes through; the key stays on the server", async () => {
  const express = (await import("express")).default;
  const { createAudioStreamRouter } =
    await import("../src/routes/socialAudioStream.js");
  const { createStreamSigner } =
    await import("../src/social/audio/streamToken.js");
  const signer = createStreamSigner({ secret: "s".repeat(32) });
  const seen = [];
  const aureonMusic = {
    preview: async (trackId, { range }) => {
      seen.push({ trackId, range });
      return new Response(Buffer.from("ID3preview"), {
        status: range ? 206 : 200,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": "10",
          ...(range ? { "content-range": "bytes 0-9/100" } : {}),
          "accept-ranges": "bytes",
        },
      });
    },
  };
  const app = express();
  app.use(
    "/v1/social/audio",
    createAudioStreamRouter({
      getServices: async () => ({ streamSigner: signer, aureonMusic }),
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1/social/audio/aureon`;
  try {
    const bad = await fetch(`${base}/trk_calm01/preview?exp=1&sig=nope`);
    assert.equal(bad.status, 403);
    assert.equal(seen.length, 0);
    const { exp, sig } = signer.sign("aureon:trk_calm01");
    const url = `${base}/trk_calm01/preview?exp=${exp}&sig=${encodeURIComponent(sig)}`;
    const ok = await fetch(url, { headers: { Range: "bytes=0-9" } });
    assert.equal(ok.status, 206);
    assert.equal(ok.headers.get("content-type"), "audio/mpeg");
    assert.equal(ok.headers.get("content-range"), "bytes 0-9/100");
    assert.equal(Buffer.from(await ok.arrayBuffer()).toString(), "ID3preview");
    assert.deepEqual(seen, [{ trackId: "trk_calm01", range: "bytes=0-9" }]);
    // A link for one track doesn't play another.
    const other = await fetch(url.replace("trk_calm01", "trk_other"));
    assert.equal(other.status, 403);
  } finally {
    server.close();
  }
});
