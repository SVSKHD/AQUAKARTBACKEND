import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import { createBlogTools } from "../src/services/mcp/blogTools.js";
import { createInstagramTools } from "../src/services/mcp/instagramTools.js";
import { createSocialTools } from "../src/services/mcp/socialTools.js";
import {
  createReelUploadTools,
  parseContentRange,
} from "../src/services/mcp/reelUploadTools.js";
import { createAquakartMcpServer } from "../src/services/mcp/server.js";
import { MCP_SCOPES, SCOPE_PERMISSIONS } from "../src/services/mcp/config.js";
import { createReelService } from "../src/social/reels/reels.js";
import { publishBlockers } from "../src/social/views.js";
import { createPublishScheduler } from "../src/social/publishSchedule.js";
import { createYoutubePublisher } from "../src/social/youtube/publisher.js";
import { youtubeWanted } from "../src/social/views.js";
import { PERMISSIONS } from "../src/constants/permissions.js";
import { GraphError } from "../src/services/mcp/instagramGraph.js";
import {
  SAFE_AREA,
  buildBrandArgs,
  checkSourceProbe,
  composeBrandOverlay,
  createExternalReelProcessor,
} from "../src/social/reels/externalReel.js";
import {
  createClock,
  createFakeGraph,
  createFakeUploader,
  createMemoryStore,
  ctxFor,
  objectId,
  runnerFor,
  testConfig,
} from "./support/mcpFakes.js";

// Finished Reel videos sent through MCP: upload session (resumable PUT),
// checks + branding (fake FFmpeg here; real FFmpeg in the last test when it
// is installed), the CRM draft, replacement and the publish hand-off.
// Nothing is sent to Meta or Cloudinary: fakes only.

const CLAUDE = ctxFor(
  [MCP_SCOPES.socialRead, MCP_SCOPES.socialWrite, MCP_SCOPES.socialUpload],
  { clientName: "Claude Code" },
);
const OTHER_STAFF = ctxFor(
  [MCP_SCOPES.socialRead, MCP_SCOPES.socialWrite, MCP_SCOPES.socialUpload],
  { adminUserId: "64b0000000000000000000ff" },
);
const REVIEWER = ctxFor([], {
  clientId: "crm",
  adminUserId: "64b0000000000000000000aa",
});
const CAPTION =
  "Hard water leaves white spots. Here's how a softener fixes it. #HardWater #Aquakart";
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
const tokenOf = (url) => url.split("/").pop();
const rejects = async (promise, code) => {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
};

// A fake processor: the "video" is text; "BAD" in it is refused, "CRASH"
// fails like an FFmpeg crash (retryable).
const fakeProcessor = () => {
  // brand: encodes with the logo; plain: encodes without (logo null);
  // asIs: "ASIS" in the file means it already passes the Reels checks.
  const calls = { inspect: 0, brand: 0, plain: 0, asIs: 0 };
  return {
    calls,
    async inspectSource(file) {
      calls.inspect += 1;
      const text = (await readFile(file)).toString();
      if (text.includes("BAD"))
        return {
          problems: ["The video is 1920x1080; a Reel must be vertical 9:16"],
          summary: { width: 1920, height: 1080 },
          plan: null,
        };
      return {
        problems: [],
        summary: { width: 1080, height: 1920, durationSec: 12, hasAudio: true },
        plan: {
          durationSec: 12,
          hasAudio: !text.includes("SILENT"),
          copyAudio: false,
        },
      };
    },
    async asIs(file, { plan }) {
      calls.asIs += 1;
      const buffer = await readFile(file);
      const text = buffer.toString();
      if (!text.includes("ASIS"))
        return { ok: false, problems: ["frame rate 25 fps, not 30"] };
      return {
        ok: true,
        problems: [],
        buffer,
        sha256: sha(buffer),
        summary: {
          profile: "standard",
          durationSec: plan.durationSec,
          width: 1080,
          height: 1920,
          fps: 30,
          videoCodec: "h264",
          audioCodec: plan.hasAudio ? "aac" : null,
          hasAudio: plan.hasAudio,
        },
        poster: Buffer.from(`cover:${text}`),
        posterSha256: sha(Buffer.from(`cover:${text}`)),
        audio: plan.hasAudio ? "copy" : "none",
      };
    },
    async brand(file, { plan, logo }) {
      if (logo === null) calls.plain += 1;
      else {
        calls.brand += 1;
        assert.ok(Buffer.isBuffer(logo) && logo.length, "logo bytes given");
      }
      const text = (await readFile(file)).toString();
      if (text.includes("CRASH"))
        throw Object.assign(new Error("ffmpeg exited with code 1"), {
          code: "RENDER_FAILED",
        });
      if (logo && text.includes("NOBRAND"))
        throw Object.assign(new Error("The logo couldn't be placed"), {
          code: "BRANDING_UNAVAILABLE",
        });
      const buffer = Buffer.from(`${logo ? "branded" : "plain"}:${text}`);
      return {
        buffer,
        sha256: sha(buffer),
        summary: {
          profile: "standard",
          durationSec: plan.durationSec,
          width: 1080,
          height: 1920,
          fps: 30,
          videoCodec: "h264",
          videoProfile: "High",
          videoLevel: 4.1,
          audioCodec: plan.hasAudio ? "aac" : null,
          audioSampleRate: plan.hasAudio ? 48000 : null,
          audioChannels: plan.hasAudio ? 2 : null,
          hasAudio: plan.hasAudio,
          audioMaxDb: plan.hasAudio ? -8 : null,
        },
        poster: Buffer.from(`cover:${text}`),
        posterSha256: sha(Buffer.from(`cover:${text}`)),
        audio: plan.hasAudio ? "transcode" : "none",
        placement: logo ? { plate: { x: 64, y: 250 } } : null,
      };
    },
  };
};

const setup = async ({ processor = fakeProcessor(), env = {} } = {}) => {
  // Blog Automation settings the social tools and the scheduler read.
  const settings = {
    social: {
      autoPublish: { enabled: false },
      reels: { allowSilentPublish: true },
    },
  };
  const clock = createClock("2026-12-24T04:00:00.000Z");
  const store = createMemoryStore(clock);
  const uploader = createFakeUploader();
  const graph = createFakeGraph(clock);
  const uploadDir = await mkdtemp(path.join(tmpdir(), "reel-import-test-"));
  const config = testConfig({ MCP_REEL_UPLOAD_DIR: uploadDir, ...env });
  const runOperation = runnerFor(store, clock);
  const audits = [];
  const logs = [];
  const audit = async (entry) => audits.push(entry);
  const log = { log: (line) => logs.push(line), error: () => {} };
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
  const stored = [];
  const storage = {
    failNext: 0,
    async uploadVideo(buffer, { publicId }) {
      if (storage.failNext > 0) {
        storage.failNext -= 1;
        throw Object.assign(new Error("Cloudinary down"), {
          code: "STORAGE_UNAVAILABLE",
        });
      }
      stored.push({ publicId, bytes: buffer.length });
      return {
        publicId,
        url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp4`,
        bytes: buffer.length,
      };
    },
  };
  const logo = { loads: 0, fail: false };
  const scheduled = [];
  const reelUploads = createReelUploadTools({
    store,
    config,
    storage,
    processor,
    loadBrandLogo: async () => {
      logo.loads += 1;
      if (logo.fail)
        throw Object.assign(new Error("logo download failed"), {
          code: "BRANDING_UNAVAILABLE",
        });
      return {
        buffer: Buffer.from("official-logo-png"),
        url: "https://res.cloudinary.com/aquakartproducts/image/upload/logo-white.png",
        variant: "white",
        widthPercent: 16,
      };
    },
    storePoster: async ({ buffer, sha256 }) => ({
      mediaId: objectId(),
      publicId: `Blogs/mcp_${sha256.slice(0, 32)}`,
      imageUrl: `https://res.cloudinary.com/demo/image/upload/Blogs/mcp_${sha256.slice(0, 32)}.jpg`,
      width: 1080,
      height: 1920,
      format: "jpg",
      bytes: buffer.length,
      sha256,
    }),
    audit,
    now: clock.now,
    log,
    host: "test-host",
    newObjectId: objectId,
    // Tests run processing explicitly.
    schedule: (fn) => scheduled.push(fn),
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
    reelUploads,
    getSettings: async () => settings,
  });
  // The whole flow up to a ready upload.
  const upload = async (
    content,
    {
      key = `reel-${randomBytes(4).toString("hex")}`,
      ctx = CLAUDE,
      ...rest
    } = {},
  ) => {
    const bytes = Buffer.from(content);
    const created = await reelUploads.createReelUpload(
      { idempotencyKey: key, bytes: bytes.length, sha256: sha(bytes), ...rest },
      ctx,
    );
    return { bytes, created, token: tokenOf(created.upload.uploadUrl), key };
  };
  const ready = async (content, options) => {
    const sent = await upload(content, options);
    await reelUploads.receive(sent.token, Readable.from([sent.bytes]), {
      contentLength: sent.bytes.length,
    });
    const processed = await reelUploads.processNext();
    assert.equal(processed.processed, true, JSON.stringify(processed));
    return sent;
  };
  return {
    clock,
    store,
    graph,
    config,
    social,
    reelUploads,
    storage,
    stored,
    settings,
    logo,
    audits,
    logs,
    uploadDir,
    scheduled,
    processor,
    upload,
    ready,
    cleanup: () => rm(uploadDir, { recursive: true, force: true }),
  };
};

const draftArgs = (uploadId, extra = {}) => ({
  idempotencyKey: `draft-${uploadId}`,
  uploadId,
  title: "Softener explainer Reel",
  caption: CAPTION,
  category: "education",
  language: "en",
  ...extra,
});

// ---- Optional branding overlay ------------------------------------------

const AUTO = ctxFor(
  [
    MCP_SCOPES.socialRead,
    MCP_SCOPES.socialWrite,
    MCP_SCOPES.socialUpload,
    MCP_SCOPES.socialAutopublish,
  ],
  { clientName: "Claude Code" },
);

test("overlay: a pre-branded video that meets the checks is kept exactly as uploaded; the overlay starts off", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-ASIS-prebranded", { preBranded: true });
    const record = t.store.reelUploads[0];
    assert.equal(t.processor.calls.plain, 0, "not re-encoded");
    assert.equal(t.processor.calls.brand, 1, "branded version made too");
    const { upload } = await t.reelUploads.getReelUpload(
      { uploadId: sent.created.upload.uploadId },
      CLAUDE,
    );
    assert.equal(upload.preBranded, true);
    assert.deepEqual(
      { ...upload.overlay, error: upload.overlay.error },
      { enabled: false, available: true, keptAsUploaded: true, error: null },
    );
    // The preview is the original file, byte for byte.
    const original = `aquakart/social-reels/reel_${record.reservedPostId}_${sha(sent.bytes).slice(0, 16)}`;
    assert.match(upload.preview.videoUrl, new RegExp(`${original}\\.mp4$`));
    assert.equal(
      t.stored.find((file) => file.publicId === original).bytes,
      sent.bytes.length,
    );
    assert.equal(t.stored.length, 2, "original (= plain) + branded");

    const { post } = await t.social.createReelDraft(
      draftArgs(upload.uploadId),
      CLAUDE,
    );
    assert.equal(post.status, "draft");
    assert.match(post.reel.video.url, new RegExp(`${original}\\.mp4$`));
    assert.equal(post.reel.external.preBranded, true);
    assert.equal(post.reel.external.overlay.enabled, false);
    assert.equal(post.reel.external.overlay.available, true);
    assert.equal(post.reel.external.variants.keptAsUploaded, true);
  } finally {
    await t.cleanup();
  }
});

test("overlay: a pre-branded video that needs encoding gets no logo added; the original is kept too", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-25fps-prebranded", { preBranded: true });
    assert.equal(t.processor.calls.plain, 1, "encoded without the overlay");
    const record = t.store.reelUploads[0];
    assert.match(
      record.video.publicId,
      new RegExp(sha(Buffer.from("plain:VIDEO-25fps-prebranded")).slice(0, 16)),
    );
    assert.equal(record.variants.original.publishable, false);
    assert.equal(
      record.variants.original.publicId.endsWith(sha(sent.bytes).slice(0, 16)),
      true,
    );
    assert.equal(
      record.branding.domain,
      "aquakart.co.in",
      "branded version exists",
    );
    assert.equal(t.stored.length, 3);
  } finally {
    await t.cleanup();
  }
});

test("overlay: the CRM switch changes the published video; approval and schedule are dropped; preview = published", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-ASIS-toggle", { preBranded: true });
    let { post } = await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId),
      CLAUDE,
    );
    const plainUrl = post.reel.video.url;
    // On: the branded version.
    let result = await t.social.setReelOverlay(
      { postId: post.postId, enabled: true, expectedRevision: post.revision },
      REVIEWER,
    );
    assert.equal(result.changed, true);
    post = t.social.view(result.post);
    assert.match(
      post.reel.video.url,
      new RegExp(sha(Buffer.from("branded:VIDEO-ASIS-toggle")).slice(0, 16)),
    );
    assert.equal(post.reel.external.overlay.enabled, true);
    assert.equal(post.reel.ready, true, "no render needed");
    // Same again: nothing changes.
    result = await t.social.setReelOverlay(
      { postId: post.postId, enabled: true },
      REVIEWER,
    );
    assert.equal(result.changed, false);

    // Approved + scheduled, then switched off: back to draft, schedule
    // cancelled, the plain video in use.
    await t.social.reviewSocialPost(
      { postId: post.postId, decision: "approved" },
      REVIEWER,
    );
    const stored = t.store.socialPosts[0];
    stored.publishSchedule = {
      state: "scheduled",
      mode: "later",
      at: new Date("2026-12-25T04:00:00Z"),
      nextAttemptAt: new Date("2026-12-25T04:00:00Z"),
    };
    result = await t.social.setReelOverlay(
      { postId: post.postId, enabled: false },
      REVIEWER,
    );
    post = t.social.view(result.post);
    assert.equal(post.status, "draft");
    assert.equal(post.publishSchedule.state, "cancelled");
    assert.equal(post.reel.video.url, plainUrl);
    assert.match(post.log.at(-1).note, /overlay off; approval removed/);

    // Approve and publish: Instagram gets exactly the previewed video.
    await t.social.reviewSocialPost(
      { postId: post.postId, decision: "approved" },
      REVIEWER,
    );
    await t.social.publishSocialPost({ postId: post.postId }, REVIEWER);
    const container = [...t.graph.containers.values()][0];
    assert.equal(container.videoUrl, plainUrl);
    // Published: the switch is refused.
    await rejects(
      t.social.setReelOverlay({ postId: post.postId, enabled: true }, REVIEWER),
      "SOCIAL_POST_NOT_EDITABLE",
    );
  } finally {
    await t.cleanup();
  }
});

test("overlay: a version that couldn't be made disables that side of the switch, never the upload", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-ASIS-NOBRAND", { preBranded: true });
    const { upload } = await t.reelUploads.getReelUpload(
      { uploadId: sent.created.upload.uploadId },
      CLAUDE,
    );
    assert.equal(upload.status, "ready");
    assert.equal(upload.overlay.available, false);
    assert.equal(upload.overlay.error.code, "BRANDING_UNAVAILABLE");
    const { post } = await t.social.createReelDraft(
      draftArgs(upload.uploadId),
      CLAUDE,
    );
    await rejects(
      t.social.setReelOverlay({ postId: post.postId, enabled: true }, REVIEWER),
      "OVERLAY_UNAVAILABLE",
    );
    // Not pre-branded: branding is still required.
    const other = await t.upload("VIDEO-NOBRAND-2");
    await t.reelUploads.receive(other.token, Readable.from([other.bytes]), {});
    const result = await t.reelUploads.processNext();
    assert.equal(result.retry, true);
    assert.equal(result.code, "BRANDING_UNAVAILABLE");
  } finally {
    await t.cleanup();
  }
});

test("overlay: default uploads are branded and can be switched off; preBranded is part of the upload key", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-default", { key: "reel-key-default" });
    const { post } = await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId),
      CLAUDE,
    );
    assert.equal(post.reel.external.overlay.enabled, true);
    assert.match(
      post.reel.video.url,
      new RegExp(sha(Buffer.from("branded:VIDEO-default")).slice(0, 16)),
    );
    const off = await t.social.setReelOverlay(
      { postId: post.postId, enabled: false },
      REVIEWER,
    );
    assert.match(
      t.social.view(off.post).reel.video.url,
      new RegExp(sha(Buffer.from("plain:VIDEO-default")).slice(0, 16)),
    );
    await rejects(
      t.reelUploads.createReelUpload(
        {
          idempotencyKey: "reel-key-default",
          bytes: sent.bytes.length,
          sha256: sha(sent.bytes),
          preBranded: true,
        },
        CLAUDE,
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    // Media cleanup keeps every version with the post (none is an orphan).
    const stored = t.store.socialPosts[0];
    const kept = [
      stored.reel.render.video.publicId,
      ...Object.values(stored.reel.external.variants).map((v) => v.publicId),
    ];
    for (const file of t.stored) assert.ok(kept.includes(file.publicId));
  } finally {
    await t.cleanup();
  }
});

// ---- Automatic publishing -------------------------------------------------

const autoScheduler = (t, kicks = []) =>
  createPublishScheduler({
    store: t.store,
    socialTools: t.social,
    config: t.config,
    getSettings: async () => t.settings,
    clock: t.clock.now,
    kickPublish: async () => kicks.push("kick"),
    log: { log: () => {}, error: () => {} },
  });

test("autopublish: needs the social:autopublish scope and the master switch, checked before anything is created", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-ASIS-auto1", { preBranded: true });
    const id = sent.created.upload.uploadId;
    await rejects(
      t.social.createReelDraft(
        draftArgs(id, { publishMode: "auto_now" }),
        CLAUDE,
      ),
      "INSUFFICIENT_SCOPE",
    );
    await rejects(
      t.social.createReelDraft(
        draftArgs(id, {
          idempotencyKey: "draft-auto-off",
          publishMode: "auto_now",
        }),
        AUTO,
      ),
      "AUTO_PUBLISH_DISABLED",
    );
    assert.equal(t.store.socialPosts.length, 0, "no draft was made");
    t.settings.social.autoPublish.enabled = true;
    await rejects(
      t.social.createReelDraft(
        draftArgs(id, {
          idempotencyKey: "draft-auto-soon",
          publishMode: "auto_scheduled",
          publishAt: new Date(t.clock.now().getTime() + 10_000).toISOString(),
        }),
        AUTO,
      ),
      "VALIDATION_FAILED",
    );
    assert.equal(t.store.socialPosts.length, 0);
    // The scope maps to its own CRM permission, given to no role by default.
    assert.equal(
      SCOPE_PERMISSIONS[MCP_SCOPES.socialAutopublish],
      "social.autopublish",
    );
    assert.ok(PERMISSIONS.includes("social.autopublish"));
  } finally {
    await t.cleanup();
  }
});

test("autopublish: auto_now publishes once without approval through the normal flow; retries never post twice", async () => {
  const t = await setup();
  try {
    t.settings.social.autoPublish.enabled = true;
    const kicks = [];
    const scheduler = autoScheduler(t, kicks);
    t.social.setPublishKick(async () => kicks.push("kick"));
    const sent = await t.ready("VIDEO-ASIS-auto2", { preBranded: true });
    const args = draftArgs(sent.created.upload.uploadId, {
      publishMode: "auto_now",
      threads: false,
    });
    const created = await t.social.createReelDraft(args, AUTO);
    assert.deepEqual(created.publishMode, { applied: true });
    let post = created.post;
    assert.equal(post.status, "approved");
    assert.equal(post.review.auto, true);
    assert.equal(post.publishMode.mode, "auto_now");
    assert.equal(post.publishSchedule.auto, true);
    assert.equal(post.publishSchedule.state, "scheduled");
    assert.equal(kicks.length, 1, "the publish job is started at once");
    assert.ok(t.audits.some((a) => a.action === "mcp.social.autopublish"));

    const summary = await scheduler.publishDue();
    assert.equal(summary.published, 1);
    post = t.social.view(t.store.socialPosts[0]);
    assert.equal(post.status, "published");
    assert.equal(post.publishSchedule.state, "published");
    assert.equal(t.graph.calls.publishContainer, 1);

    // The same call again, the same upload under a new key, the job again:
    // the same post, nothing posted twice.
    const replay = await t.social.createReelDraft(args, AUTO);
    assert.equal(replay.post.postId, post.postId);
    const again = await t.social.createReelDraft(
      { ...args, idempotencyKey: "draft-auto2-other" },
      AUTO,
    );
    assert.equal(again.alreadyExists, true);
    assert.equal(
      again.publishMode.applied,
      false,
      "a published post isn't re-planned",
    );
    assert.equal((await scheduler.publishDue()).published, 0);
    assert.equal(t.graph.calls.publishContainer, 1);
    assert.equal(t.store.socialPosts.length, 1);
  } finally {
    await t.cleanup();
  }
});

test("autopublish: auto_scheduled waits for its time, retries a transient Meta failure with backoff, then publishes once", async () => {
  const t = await setup();
  try {
    t.settings.social.autoPublish.enabled = true;
    const scheduler = autoScheduler(t);
    const sent = await t.ready("VIDEO-ASIS-auto3", { preBranded: true });
    const at = new Date(t.clock.now().getTime() + 2 * 60 * 60 * 1000);
    const { post } = await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId, {
        publishMode: "auto_scheduled",
        publishAt: at.toISOString(),
      }),
      AUTO,
    );
    assert.equal(post.publishMode.mode, "auto_scheduled");
    assert.equal(post.publishSchedule.at, at.toISOString());
    assert.equal((await scheduler.publishDue()).published, 0, "not yet");
    t.clock.advance(2 * 60 * 60 * 1000 + 1000);
    t.graph.failCreate = new GraphError(
      "META_TIMEOUT",
      "Meta did not answer in time",
      {
        transient: true,
      },
    );
    const first = await scheduler.publishDue();
    assert.equal(first.retrying, 1);
    let stored = t.social.view(t.store.socialPosts[0]);
    assert.equal(stored.publishSchedule.state, "scheduled");
    assert.ok(stored.publishSchedule.lastError, "the failure is shown");
    t.graph.failCreate = null;
    assert.equal(
      (await scheduler.publishDue()).published,
      0,
      "waits for the backoff",
    );
    t.clock.advance(3 * 60 * 1000);
    assert.equal((await scheduler.publishDue()).published, 1);
    stored = t.social.view(t.store.socialPosts[0]);
    assert.equal(stored.status, "published");
    assert.equal(t.graph.calls.publishContainer, 1);
  } finally {
    await t.cleanup();
  }
});

test("autopublish: switching the master switch off sends waiting automatic posts back to review, never out", async () => {
  const t = await setup();
  try {
    t.settings.social.autoPublish.enabled = true;
    const scheduler = autoScheduler(t);
    const sent = await t.ready("VIDEO-ASIS-auto4", { preBranded: true });
    await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId, {
        publishMode: "auto_scheduled",
        publishAt: new Date(
          t.clock.now().getTime() + 60 * 60 * 1000,
        ).toISOString(),
      }),
      AUTO,
    );
    t.settings.social.autoPublish.enabled = false;
    t.clock.advance(60 * 60 * 1000 + 1000);
    const summary = await scheduler.publishDue();
    assert.equal(summary.held, 1);
    assert.equal(summary.published, 0);
    const post = t.social.view(t.store.socialPosts[0]);
    assert.equal(post.status, "draft");
    assert.equal(post.review, null);
    assert.equal(post.publishSchedule.state, "cancelled");
    assert.equal(post.publishMode.mode, "manual");
    assert.match(post.log.at(-1).note, /switched off/);
    assert.equal(t.graph.calls.createContainer, 0, "nothing sent to Meta");
  } finally {
    await t.cleanup();
  }
});

test("autopublish: manual cancels a pending automatic publish (MCP and CRM); a post that fails the checks stays a draft", async () => {
  const t = await setup();
  try {
    t.settings.social.autoPublish.enabled = true;
    const first = await t.ready("VIDEO-ASIS-auto5", { preBranded: true });
    let { post } = await t.social.createReelDraft(
      draftArgs(first.created.upload.uploadId, {
        publishMode: "auto_scheduled",
        publishAt: new Date(
          t.clock.now().getTime() + 60 * 60 * 1000,
        ).toISOString(),
      }),
      AUTO,
    );
    ({ post } = await t.social.updateSocialDraft(
      {
        idempotencyKey: "to-manual-0001",
        postId: post.postId,
        publishMode: "manual",
      },
      CLAUDE,
    ));
    assert.equal(post.status, "draft");
    assert.equal(post.publishMode.mode, "manual");
    assert.equal(post.publishSchedule.state, "cancelled");
    // Again automatic, then the CRM switches it to manual.
    ({ post } = await t.social.updateSocialDraft(
      {
        idempotencyKey: "to-auto-0001",
        postId: post.postId,
        publishMode: "auto_scheduled",
        publishAt: new Date(
          t.clock.now().getTime() + 30 * 60 * 1000,
        ).toISOString(),
      },
      AUTO,
    ));
    assert.equal(post.status, "approved");
    const crm = await t.social.setManualPublishing(
      { postId: post.postId },
      REVIEWER,
    );
    assert.equal(crm.post.status, "draft");
    assert.equal(t.social.view(crm.post).publishMode.mode, "manual");

    // Silent Reels switched off and a silent video: created for review,
    // not published (applied false with the reason).
    t.settings.social.reels.allowSilentPublish = false;
    const silent = await t.ready("VIDEO-ASIS-SILENT-auto6", {
      preBranded: true,
    });
    const created = await t.social.createReelDraft(
      draftArgs(silent.created.upload.uploadId, { publishMode: "auto_now" }),
      AUTO,
    );
    assert.equal(created.post.status, "draft");
    assert.equal(created.publishMode.applied, false);
    assert.equal(created.publishMode.code, "AUDIO_REQUIRED");

    // Manual workflows are unchanged: a draft can't be published.
    await rejects(
      t.social.publishSocialPost({ postId: created.post.postId }, CLAUDE),
      "SOCIAL_POST_NOT_APPROVED",
    );
  } finally {
    await t.cleanup();
  }
});

// ---- Pure checks -----------------------------------------------------

const probeOf = ({
  width = 1080,
  height = 1920,
  codec = "h264",
  fps = "30/1",
  duration = 12,
  audio = {
    codec_name: "aac",
    profile: "LC",
    sample_rate: "48000",
    channels: 2,
    bit_rate: "128000",
    duration: "12.000",
  },
  rotation = 0,
  format = "mov,mp4,m4a,3gp,3g2,mj2",
  brand = "isom",
} = {}) => ({
  format: {
    format_name: format,
    duration: String(duration),
    tags: { major_brand: brand },
  },
  streams: [
    {
      codec_type: "video",
      codec_name: codec,
      width,
      height,
      avg_frame_rate: fps,
      r_frame_rate: fps,
      pix_fmt: "yuv420p",
      duration: String(duration),
      ...(rotation ? { side_data_list: [{ rotation }] } : {}),
    },
    ...(audio ? [{ codec_type: "audio", ...audio }] : []),
  ],
});

test("source checks: accepts vertical H.264 MP4, silent or with audio", () => {
  const ok = checkSourceProbe(probeOf(), { bytes: 10_000_000 });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.plan.copyAudio, true, "compliant AAC is copied");
  const silent = checkSourceProbe(probeOf({ audio: null }), { bytes: 10 });
  assert.deepEqual(silent.problems, []);
  assert.equal(silent.plan.hasAudio, false);
  const voice = checkSourceProbe(
    probeOf({
      audio: {
        codec_name: "mp3",
        sample_rate: "44100",
        channels: 1,
        duration: "12",
      },
    }),
    { bytes: 10 },
  );
  assert.deepEqual(voice.problems, []);
  assert.equal(voice.plan.copyAudio, false, "MP3 narration is encoded to AAC");
  const small = checkSourceProbe(
    probeOf({ width: 720, height: 1280, fps: "60/1" }),
    { bytes: 10 },
  );
  assert.deepEqual(
    small.problems,
    [],
    "720x1280 at 60 fps is scaled/converted",
  );
});

test("source checks: refuses what can't become a Reel", () => {
  const problems = (overrides, opts = {}) =>
    checkSourceProbe(probeOf(overrides), { bytes: 10, ...opts }).problems.join(
      " | ",
    );
  assert.match(problems({ width: 1920, height: 1080 }), /vertical 9:16/);
  assert.match(problems({ codec: "hevc" }), /not H\.264/);
  assert.match(problems({ rotation: -90 }), /rotation/);
  assert.match(problems({ duration: 2 }), /at least 3 s/);
  assert.match(problems({ duration: 200 }), /at most 90 s/);
  assert.match(problems({ width: 540, height: 960 }), /at least 720x1280/);
  assert.match(problems({ brand: "qt" }), /not an MP4/);
  assert.match(problems({ format: "matroska,webm" }), /not an MP4/);
  assert.match(problems({}, { bytes: 200 * 1024 * 1024 }), /at most/);
  assert.match(problems({ fps: "15/1" }), /frame rate/);
});

test("FFmpeg arguments: overlay on every frame, metadata dropped, audio copy or AAC", () => {
  const common = {
    input: "/in.mp4",
    overlayPath: "/brand.png",
    output: "/out.mp4",
    durationSec: 12,
    hasAudio: true,
  };
  const copy = buildBrandArgs({ ...common, copyAudio: true });
  const graph = copy[copy.indexOf("-filter_complex") + 1];
  assert.match(graph, /scale=1080:1920/);
  assert.match(graph, /overlay=0:0/);
  assert.ok(!graph.includes("[a]"), "copied audio is not filtered");
  assert.deepEqual(
    copy.slice(
      copy.indexOf("-map_metadata"),
      copy.indexOf("-map_metadata") + 2,
    ),
    ["-map_metadata", "-1"],
  );
  assert.equal(copy[copy.indexOf("-c:a") + 1], "copy");
  assert.ok(copy.includes("0:a:0"));
  assert.ok(copy.includes("+faststart"));
  const encode = buildBrandArgs({ ...common, copyAudio: false });
  assert.match(
    encode[encode.indexOf("-filter_complex") + 1],
    /aresample=48000,apad\[a\]/,
  );
  assert.equal(encode[encode.indexOf("-c:a") + 1], "aac");
  assert.equal(encode[encode.indexOf("-t") + 1], "12.000");
  const silent = buildBrandArgs({
    ...common,
    hasAudio: false,
    copyAudio: false,
  });
  assert.ok(silent.includes("-an"));
});

test("brand overlay: real logo bytes, kept proportions, inside the safe area", async () => {
  const logo = await sharp({
    create: { width: 300, height: 100, channels: 4, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  const { overlay, placement } = await composeBrandOverlay({
    logo,
    widthPercent: 16,
  });
  const meta = await sharp(overlay).metadata();
  assert.equal(meta.width, 1080);
  assert.equal(meta.height, 1920);
  // 16% of 1080 = 173 px wide; 3:1 logo stays 3:1.
  assert.equal(placement.logo.width, 173);
  assert.equal(placement.logo.height, 58);
  assert.ok(placement.plate.x >= SAFE_AREA.left);
  assert.ok(placement.plate.y >= SAFE_AREA.top);
  assert.ok(
    placement.plate.x + placement.plate.width <= 1080 - SAFE_AREA.right,
  );
  assert.ok(
    placement.plate.y + placement.plate.height <= 1920 - SAFE_AREA.bottom,
  );
  assert.ok(placement.domain.width > 100, "aquakart.co.in is drawn");
  await assert.rejects(composeBrandOverlay({ logo: Buffer.alloc(0) }), {
    code: "BRANDING_UNAVAILABLE",
  });
  await assert.rejects(
    composeBrandOverlay({ logo: Buffer.from("not a png") }),
    {
      code: "BRANDING_UNAVAILABLE",
    },
  );
});

test("Content-Range parsing", () => {
  assert.deepEqual(parseContentRange("bytes 10-19/100", 100), {
    start: 10,
    end: 19,
    length: 10,
  });
  assert.equal(parseContentRange(undefined, 100), null);
  assert.throws(() => parseContentRange("bytes 0-9/99", 100), /total/);
  assert.throws(() => parseContentRange("bytes 5-2/100", 100), /out of range/);
  assert.throws(() => parseContentRange("items 0-1/100", 100), /look like/);
});

// ---- Upload sessions ---------------------------------------------------

test("upload: whole file, checked, branded and stored; the URL token is never kept or logged", async () => {
  const t = await setup();
  try {
    const sent = await t.upload("VIDEO-1", { fileName: "softener.mp4" });
    const { upload } = sent.created;
    assert.equal(upload.status, "pending");
    assert.match(
      upload.uploadUrl,
      /^http:\/\/localhost:5300\/v1\/mcp\/reel-uploads\/[A-Za-z0-9_-]{43}$/,
    );
    assert.match(sent.created.instructions, /Content-Range|-C/);
    const record = t.store.reelUploads[0];
    assert.notEqual(record.tokenHash, sent.token);
    assert.ok(!JSON.stringify(t.store.reelUploads).includes(sent.token));

    const result = await t.reelUploads.receive(
      sent.token,
      Readable.from([sent.bytes]),
      {
        contentLength: sent.bytes.length,
      },
    );
    assert.equal(result.complete, true);
    assert.equal(result.status, "received");
    assert.equal(
      t.scheduled.length,
      1,
      "processing starts right after the last byte",
    );
    await t.scheduled[0]();
    const { upload: done } = await t.reelUploads.getReelUpload(
      { uploadId: upload.uploadId },
      CLAUDE,
    );
    assert.equal(done.status, "ready");
    assert.equal(done.sha256, sha(sent.bytes));
    assert.equal(done.validation.ok, true);
    assert.equal(done.branding.domain, "aquakart.co.in");
    assert.match(
      done.branding.logoUrl,
      /res\.cloudinary\.com\/aquakartproducts/,
    );
    assert.match(
      done.preview.videoUrl,
      /social-reels\/reel_[a-f0-9]{24}_[a-f0-9]{16}\.mp4$/,
    );
    assert.equal(done.preview.hasAudio, true);
    // The stored video is named after the post it will become (cleanup).
    assert.ok(
      t.stored.some(
        (file) =>
          file.publicId ===
          `aquakart/social-reels/reel_${record.reservedPostId}_${sha(Buffer.from("branded:VIDEO-1")).slice(0, 16)}`,
      ),
    );
    // Every stored version is named after the same post.
    assert.ok(
      t.stored.every((file) =>
        file.publicId.startsWith(
          `aquakart/social-reels/reel_${record.reservedPostId}_`,
        ),
      ),
    );
    // Temp file removed after processing.
    await assert.rejects(
      stat(path.join(t.uploadDir, `${upload.uploadId}.mp4.part`)),
    );
    const logged = t.logs.join("\n");
    assert.ok(!logged.includes(sent.token), "the token is never logged");
    assert.ok(
      !logged.includes("reel-uploads/"),
      "the upload URL is never logged",
    );
  } finally {
    await t.cleanup();
  }
});

test("upload: an interrupted transfer resumes from the received offset", async () => {
  const t = await setup();
  try {
    const content = "VIDEO-" + "x".repeat(4000);
    const sent = await t.upload(content);
    // The connection drops after 1,500 bytes.
    const broken = new Readable({
      read() {
        this.push(sent.bytes.subarray(0, 1500));
        this.destroy(new Error("socket hang up"));
      },
    });
    await rejects(
      t.reelUploads.receive(sent.token, broken, {}),
      "UPLOAD_INTERRUPTED",
    );
    const state = await t.reelUploads.uploadState(sent.token);
    assert.equal(state.receivedBytes, 1500);
    assert.equal(state.status, "receiving");
    // A wrong offset is refused with the right one.
    await rejects(
      t.reelUploads.receive(
        sent.token,
        Readable.from([sent.bytes.subarray(1000)]),
        {
          contentRange: `bytes 1000-${sent.bytes.length - 1}/${sent.bytes.length}`,
        },
      ),
      "OFFSET_MISMATCH",
    );
    // The rest from the offset (what curl -C 1500 -T sends).
    const rest = sent.bytes.subarray(1500);
    const done = await t.reelUploads.receive(
      sent.token,
      Readable.from([rest]),
      {
        contentRange: `bytes 1500-${sent.bytes.length - 1}/${sent.bytes.length}`,
        contentLength: rest.length,
      },
    );
    assert.equal(done.complete, true);
    const file = await readFile(
      path.join(t.uploadDir, `${sent.created.upload.uploadId}.mp4.part`),
    );
    assert.ok(file.equals(sent.bytes), "the file is byte-identical");
    assert.equal((await t.reelUploads.processNext()).processed, true);
    // Re-sending after completion is a no-op (no second processing).
    const again = await t.reelUploads.receive(
      sent.token,
      Readable.from([sent.bytes]),
      {},
    );
    assert.equal(again.alreadyComplete, true);
    assert.equal(t.processor.calls.brand, 1);
  } finally {
    await t.cleanup();
  }
});

test("upload: retries never duplicate (same key = same upload, fresh URL, bytes kept)", async () => {
  const t = await setup();
  try {
    const sent = await t.upload("VIDEO-" + "y".repeat(2000), {
      key: "reel-key-0001",
    });
    await t.reelUploads.receive(
      sent.token,
      Readable.from([sent.bytes.subarray(0, 800)]),
      {
        contentRange: `bytes 0-799/${sent.bytes.length}`,
      },
    );
    const retry = await t.reelUploads.createReelUpload(
      {
        idempotencyKey: "reel-key-0001",
        bytes: sent.bytes.length,
        sha256: sha(sent.bytes),
      },
      CLAUDE,
    );
    assert.equal(retry.replayed, true);
    assert.equal(retry.upload.uploadId, sent.created.upload.uploadId);
    assert.equal(retry.upload.receivedBytes, 800);
    const fresh = tokenOf(retry.upload.uploadUrl);
    assert.notEqual(fresh, sent.token);
    await rejects(t.reelUploads.uploadState(sent.token), "UPLOAD_NOT_FOUND");
    assert.equal(t.store.reelUploads.length, 1);
    // A different file under the same key is refused.
    await rejects(
      t.reelUploads.createReelUpload(
        { idempotencyKey: "reel-key-0001", bytes: 5 },
        CLAUDE,
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    await t.reelUploads.receive(
      fresh,
      Readable.from([sent.bytes.subarray(800)]),
      {
        contentRange: `bytes 800-${sent.bytes.length - 1}/${sent.bytes.length}`,
      },
    );
    await t.reelUploads.processNext();
    // Once ready, the same key answers with the status and no URL.
    const after = await t.reelUploads.createReelUpload(
      { idempotencyKey: "reel-key-0001", bytes: sent.bytes.length },
      CLAUDE,
    );
    assert.equal(after.upload.status, "ready");
    assert.equal(after.upload.uploadUrl, null);
  } finally {
    await t.cleanup();
  }
});

test("upload: expired URLs, unknown tokens, other staff, oversized and corrupt files", async () => {
  const t = await setup();
  try {
    const sent = await t.upload("VIDEO-EXP");
    t.clock.advance(3 * 3600 * 1000);
    await rejects(
      t.reelUploads.receive(sent.token, Readable.from([sent.bytes]), {}),
      "UPLOAD_EXPIRED",
    );
    const renewed = await t.reelUploads.createReelUpload(
      {
        idempotencyKey: sent.key,
        bytes: sent.bytes.length,
        sha256: sha(sent.bytes),
      },
      CLAUDE,
    );
    assert.equal(renewed.upload.expired, false);
    await rejects(
      t.reelUploads.uploadState("x".repeat(43)),
      "UPLOAD_NOT_FOUND",
    );
    await rejects(
      t.reelUploads.uploadState("../../etc/passwd"),
      "UPLOAD_NOT_FOUND",
    );
    await rejects(
      t.reelUploads.getReelUpload(
        { uploadId: renewed.upload.uploadId },
        OTHER_STAFF,
      ),
      "REEL_UPLOAD_NOT_FOUND",
    );
    await rejects(
      t.reelUploads.createReelUpload(
        { idempotencyKey: "big-video-01", bytes: 101 * 1024 * 1024 },
        CLAUDE,
      ),
      "VIDEO_TOO_LARGE",
    );
    // More bytes than declared.
    const small = await t.upload("VIDEO-SMALL");
    await rejects(
      t.reelUploads.receive(
        small.token,
        Readable.from([Buffer.from("VIDEO-SMALL-AND-MORE")]),
        {},
      ),
      "RANGE_TOO_LONG",
    );
    // Content-Length that doesn't match the range.
    await rejects(
      t.reelUploads.receive(small.token, Readable.from([small.bytes]), {
        contentLength: 3,
      }),
      "VALIDATION_FAILED",
    );
    // Bytes that don't match the declared SHA-256 are discarded.
    const corrupt = await t.reelUploads.createReelUpload(
      {
        idempotencyKey: "corrupt-0001",
        bytes: 9,
        sha256: sha(Buffer.from("VIDEO-ABC")),
      },
      CLAUDE,
    );
    await rejects(
      t.reelUploads.receive(
        tokenOf(corrupt.upload.uploadUrl),
        Readable.from([Buffer.from("VIDEO-XYZ")]),
        {},
      ),
      "CHECKSUM_MISMATCH",
    );
    const state = await t.reelUploads.getReelUpload(
      { uploadId: corrupt.upload.uploadId },
      CLAUDE,
    );
    assert.equal(state.upload.receivedBytes, 0);
    assert.equal(state.upload.status, "pending");
  } finally {
    await t.cleanup();
  }
});

test("processing: invalid videos are refused with the problems; failures retry with backoff, bounded", async () => {
  const t = await setup();
  try {
    const bad = await t.upload("BAD-landscape");
    await t.reelUploads.receive(bad.token, Readable.from([bad.bytes]), {});
    const refused = await t.reelUploads.processNext();
    assert.equal(refused.code, "VIDEO_INVALID");
    const { upload } = await t.reelUploads.getReelUpload(
      { uploadId: bad.created.upload.uploadId },
      CLAUDE,
    );
    assert.equal(upload.status, "failed");
    assert.match(upload.error.problems[0], /9:16/);
    assert.equal(t.processor.calls.brand, 0, "never branded");

    // Branding is required: no logo, no Reel (retried, then failed).
    t.logo.fail = true;
    const noLogo = await t.upload("VIDEO-NOLOGO");
    await t.reelUploads.receive(
      noLogo.token,
      Readable.from([noLogo.bytes]),
      {},
    );
    let result = await t.reelUploads.processNext();
    assert.equal(result.retry, true);
    assert.equal(result.code, "BRANDING_UNAVAILABLE");
    assert.equal(
      await t.reelUploads.processNext().then((r) => r.processed),
      undefined,
      "waits for the backoff",
    );
    t.clock.advance(61 * 1000);
    result = await t.reelUploads.processNext();
    assert.equal(result.retry, true);
    t.clock.advance(5 * 60 * 1000 + 1000);
    result = await t.reelUploads.processNext();
    assert.equal(result.failed, true, "gives up after 3 attempts");
    assert.equal(t.stored.length, 0, "nothing stored without branding");
    t.logo.fail = false;

    // Storage down once: retried and stored once.
    t.storage.failNext = 1;
    const flaky = await t.upload("VIDEO-FLAKY");
    await t.reelUploads.receive(flaky.token, Readable.from([flaky.bytes]), {});
    assert.equal((await t.reelUploads.processNext()).retry, true);
    t.clock.advance(61 * 1000);
    assert.equal((await t.reelUploads.processNext()).processed, true);
    // plain + branded + the original as uploaded, each once.
    assert.equal(t.stored.length, 3);
    assert.equal(new Set(t.stored.map((file) => file.publicId)).size, 3);
  } finally {
    await t.cleanup();
  }
});

test("processing: a restart mid-way is recovered; a lost temp file asks for the bytes again", async () => {
  const t = await setup();
  try {
    const sent = await t.upload("VIDEO-RESTART");
    await t.reelUploads.receive(sent.token, Readable.from([sent.bytes]), {});
    // Claimed, then the server died before finishing.
    const record = t.store.reelUploads[0];
    Object.assign(record, {
      status: "processing",
      processing: {
        attempts: 1,
        lockedUntil: new Date(t.clock.now().getTime() - 1),
      },
    });
    assert.equal((await t.reelUploads.processNext()).processed, true);
    assert.equal(t.store.reelUploads[0].processing.attempts, 2);

    const lost = await t.upload("VIDEO-LOST");
    await t.reelUploads.receive(lost.token, Readable.from([lost.bytes]), {});
    await rm(
      path.join(t.uploadDir, `${lost.created.upload.uploadId}.mp4.part`),
    );
    const result = await t.reelUploads.processNext();
    assert.equal(result.code, "UPLOAD_FILE_MISSING");
    const again = await t.reelUploads.createReelUpload(
      {
        idempotencyKey: lost.key,
        bytes: lost.bytes.length,
        sha256: sha(lost.bytes),
      },
      CLAUDE,
    );
    assert.equal(again.upload.status, "pending");
    assert.ok(again.upload.uploadUrl);
  } finally {
    await t.cleanup();
  }
});

// ---- Drafts --------------------------------------------------------------

test("draft: imported video goes to the CRM queue unpublished, never re-rendered, no duplicates", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-NARRATED");
    const uploadId = sent.created.upload.uploadId;
    const created = await t.social.createReelDraft(
      draftArgs(uploadId, {
        threads: true,
        scheduledFor: "2026-12-26T12:30:00+05:30",
      }),
      CLAUDE,
    );
    const post = created.post;
    assert.equal(created.alreadyExists, false);
    assert.equal(post.status, "draft");
    assert.equal(post.format, "reel");
    assert.equal(post.reel.ready, true);
    assert.equal(post.reel.render.status, "ready");
    assert.equal(post.reel.external.category, "education");
    assert.equal(post.reel.external.language, "en");
    assert.equal(post.reel.external.client, "Claude Code");
    assert.equal(post.reel.external.branding.domain, "aquakart.co.in");
    assert.equal(post.reel.video.hasAudio, true);
    assert.equal(post.threadsOnPublish, true);
    assert.equal(post.origin.kind, "connector");
    assert.equal(post.publishing.instagram, null, "nothing published");
    assert.deepEqual(post.checks.problems, []);
    assert.equal(
      post.postId,
      t.store.reelUploads[0].reservedPostId,
      "post id = the name of the stored video",
    );
    const raw = await t.store.findSocialPost(post.postId);
    assert.equal(raw.reel.render.configHash, raw.reel.configHash);
    assert.equal(t.store.reelUploads[0].postId, post.postId);
    assert.equal(t.store.reelUploads[0].purgeAt, null, "kept with the post");

    // Same key, same upload with a new key, same video in a new upload.
    const replay = await t.social.createReelDraft(
      draftArgs(uploadId, {
        threads: true,
        scheduledFor: "2026-12-26T12:30:00+05:30",
      }),
      CLAUDE,
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.post.postId, post.postId);
    // The same key for different arguments is refused.
    await rejects(
      t.social.createReelDraft(draftArgs(uploadId), CLAUDE),
      "IDEMPOTENCY_KEY_REUSED",
    );
    const newKey = await t.social.createReelDraft(
      draftArgs(uploadId, { idempotencyKey: "another-key-001" }),
      CLAUDE,
    );
    assert.equal(newKey.alreadyExists, true);
    assert.equal(newKey.post.postId, post.postId);
    const again = await t.ready("VIDEO-NARRATED");
    const sameVideo = await t.social.createReelDraft(
      draftArgs(again.created.upload.uploadId),
      CLAUDE,
    );
    assert.equal(sameVideo.alreadyExists, true);
    assert.equal(sameVideo.post.postId, post.postId);
    assert.equal(t.store.socialPosts.length, 1);
    assert.ok(t.audits.some((a) => a.action === "mcp.social.reel_import"));
  } finally {
    await t.cleanup();
  }
});

test("draft: not before the video is ready, never for someone else's upload", async () => {
  const t = await setup();
  try {
    const sent = await t.upload("VIDEO-WAIT");
    await rejects(
      t.social.createReelDraft(draftArgs(sent.created.upload.uploadId), CLAUDE),
      "REEL_UPLOAD_NOT_READY",
    );
    await rejects(
      t.social.createReelDraft(
        draftArgs(sent.created.upload.uploadId, {
          idempotencyKey: "other-staff-01",
        }),
        OTHER_STAFF,
      ),
      "REEL_UPLOAD_NOT_FOUND",
    );
    const bad = await t.upload("BAD-file");
    await t.reelUploads.receive(bad.token, Readable.from([bad.bytes]), {});
    await t.reelUploads.processNext();
    await rejects(
      t.social.createReelDraft(draftArgs(bad.created.upload.uploadId), CLAUDE),
      "REEL_UPLOAD_FAILED",
    );
    assert.equal(t.store.socialPosts.length, 0);
  } finally {
    await t.cleanup();
  }
});

test("CRM: caption edits keep the video; the render settings and re-render are refused", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-EDIT");
    const { post } = await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId),
      CLAUDE,
    );
    const before = await t.store.findSocialPost(post.postId);
    const edited = await t.social.editSocialPost(
      { postId: post.postId, caption: `${CAPTION} Call us today.` },
      REVIEWER,
    );
    const after = await t.store.findSocialPost(post.postId);
    assert.equal(edited.post.reel.ready, true);
    assert.equal(after.reel.render.video.url, before.reel.render.video.url);
    assert.equal(after.reel.configHash, before.reel.configHash);
    const reels = createReelService({
      store: t.store,
      audioLibrary: {},
      renderer: {},
      storage: {},
      clock: t.clock.now,
      log: { log: () => {}, error: () => {} },
    });
    for (const call of [
      () =>
        reels.saveReel(
          { postId: post.postId, config: { durationSec: 10 } },
          REVIEWER,
        ),
      () => reels.rerender({ postId: post.postId }, REVIEWER),
      () => reels.usePicture({ postId: post.postId }, REVIEWER),
      () => reels.removeReel({ postId: post.postId }, REVIEWER),
    ])
      await rejects(call(), "REEL_EXTERNAL");
    assert.equal(
      (await t.store.findSocialPost(post.postId)).reel.render.status,
      "ready",
    );
  } finally {
    await t.cleanup();
  }
});

test("replacing the video drops the approval and the schedule; needs an upload made for that post", async () => {
  const t = await setup();
  try {
    const first = await t.ready("VIDEO-V1");
    const { post } = await t.social.createReelDraft(
      draftArgs(first.created.upload.uploadId),
      CLAUDE,
    );
    await t.social.reviewSocialPost(
      { postId: post.postId, decision: "approved", note: "ok" },
      REVIEWER,
    );
    const approved = await t.store.findSocialPost(post.postId);
    assert.equal(approved.status, "approved");
    await t.store.updateSocialPost(
      post.postId,
      {},
      {
        $set: {
          publishSchedule: {
            state: "scheduled",
            at: new Date("2026-12-26T07:00:00Z"),
          },
        },
      },
    );

    // An ordinary upload (not made for this post) is refused.
    const loose = await t.ready("VIDEO-LOOSE");
    await rejects(
      t.social.updateSocialDraft(
        {
          idempotencyKey: "replace-try-01",
          postId: post.postId,
          reelUploadId: loose.created.upload.uploadId,
        },
        CLAUDE,
      ),
      "VALIDATION_FAILED",
    );
    const second = await t.ready("VIDEO-V2", { replacesPostId: post.postId });
    // A replacement upload can't make a second post.
    await rejects(
      t.social.createReelDraft(
        draftArgs(second.created.upload.uploadId),
        CLAUDE,
      ),
      "VALIDATION_FAILED",
    );
    const replaced = await t.social.updateSocialDraft(
      {
        idempotencyKey: "replace-ok-001",
        postId: post.postId,
        reelUploadId: second.created.upload.uploadId,
      },
      CLAUDE,
    );
    assert.equal(replaced.post.status, "draft", "approval removed");
    assert.equal(replaced.post.publishSchedule.state, "cancelled");
    assert.equal(replaced.post.reel.ready, true);
    const raw = await t.store.findSocialPost(post.postId);
    assert.equal(raw.reel.external.sourceSha256, sha(Buffer.from("VIDEO-V2")));
    assert.ok(raw.reel.external.replacedAt);
    assert.match(
      raw.reel.render.video.publicId,
      new RegExp(`reel_${post.postId}_`),
    );
    assert.match(raw.history.at(-1).note, /video replaced; approval removed/);
    assert.equal(t.store.socialPosts.length, 1);
    // Replacing a non-imported post is refused at upload time.
    await rejects(
      t.reelUploads.createReelUpload(
        {
          idempotencyKey: "replace-none-1",
          bytes: 10,
          replacesPostId: objectId(),
        },
        CLAUDE,
      ),
      "SOCIAL_POST_NOT_FOUND",
    );
  } finally {
    await t.cleanup();
  }
});

test("publish gates: approval required; imported narration isn't blocked as silent; Instagram gets the branded video", async () => {
  const t = await setup();
  try {
    const sent = await t.ready("VIDEO-PUBLISH");
    const { post } = await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId),
      CLAUDE,
    );
    await rejects(
      t.social.publishSocialPost({ postId: post.postId }, CLAUDE),
      "SOCIAL_POST_NOT_APPROVED",
    );
    const blockers = publishBlockers(post, {
      instagramConfigured: true,
      allowSilentPublish: false,
    });
    assert.deepEqual(
      blockers.map((b) => b.code),
      ["SOCIAL_POST_NOT_APPROVED"],
    );
    const silent = await t.ready("VIDEO-SILENT");
    const { post: quiet } = await t.social.createReelDraft(
      draftArgs(silent.created.upload.uploadId),
      CLAUDE,
    );
    assert.ok(
      publishBlockers(quiet, {
        instagramConfigured: true,
        allowSilentPublish: false,
      }).some((b) => b.code === "AUDIO_REQUIRED"),
      "a silent import follows the silent-Reel setting",
    );
    assert.deepEqual(
      publishBlockers(quiet, {
        instagramConfigured: true,
        allowSilentPublish: true,
      }).map((b) => b.code),
      ["SOCIAL_POST_NOT_APPROVED"],
    );

    await t.social.reviewSocialPost(
      { postId: post.postId, decision: "approved", note: "ok" },
      REVIEWER,
    );
    const published = await t.social.publishSocialPost(
      { postId: post.postId },
      REVIEWER,
    );
    assert.equal(published.post.status, "published");
    const container = [...t.graph.containers.values()][0];
    assert.equal(container.mediaType, "REELS");
    assert.match(container.videoUrl, /social-reels\/reel_/);
    assert.equal(t.graph.calls.createContainer, 1);
    // Publishing again changes nothing (no duplicate on Instagram).
    const again = await t.social.publishSocialPost(
      { postId: post.postId },
      REVIEWER,
    );
    assert.equal(again.alreadyPublished, true);
    assert.equal(t.graph.calls.publishContainer, 1);
  } finally {
    await t.cleanup();
  }
});

test("MCP: tools, scopes (least privilege) and the get_social_draft extension", async () => {
  const t = await setup();
  try {
    const connect = async (scopes) => {
      const server = createAquakartMcpServer({
        blogTools: {},
        instagramTools: {},
        socialTools: t.social,
        reelUploadTools: t.reelUploads,
        auth: {
          clientId: "mcp_test-client",
          clientName: "Claude Code",
          adminUserId: "64b000000000000000000001",
          scopes,
        },
        correlationId: "corr-reel-test",
        resourceMetadataUrl: "http://localhost/.well-known/x",
        log: { log: () => {}, error: () => {} },
      });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(clientSide);
      return client;
    };
    assert.equal(SCOPE_PERMISSIONS["social:upload"], "social.manage");
    const readOnly = await connect([MCP_SCOPES.socialRead]);
    const denied = await readOnly.callTool({
      name: "aquakart_create_reel_upload",
      arguments: { idempotencyKey: "denied-upload-1", bytes: 10 },
    });
    assert.equal(denied.isError, true);
    assert.equal(
      JSON.parse(denied.content[0].text).error.code,
      "INSUFFICIENT_SCOPE",
    );

    const client = await connect([
      MCP_SCOPES.socialRead,
      MCP_SCOPES.socialWrite,
      MCP_SCOPES.socialUpload,
    ]);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of [
      "aquakart_create_reel_upload",
      "aquakart_get_reel_upload",
      "aquakart_create_reel_draft",
    ])
      assert.ok(names.includes(name), name);
    const bytes = Buffer.from("VIDEO-MCP");
    const created = await client.callTool({
      name: "aquakart_create_reel_upload",
      arguments: {
        idempotencyKey: "mcp-upload-001",
        bytes: bytes.length,
        sha256: sha(bytes),
      },
    });
    assert.equal(created.isError, undefined, created.content?.[0]?.text);
    const upload = created.structuredContent.upload;
    await t.reelUploads.receive(
      tokenOf(upload.uploadUrl),
      Readable.from([bytes]),
      {},
    );
    await t.reelUploads.processNext();
    const status = await client.callTool({
      name: "aquakart_get_reel_upload",
      arguments: { uploadId: upload.uploadId },
    });
    assert.equal(status.structuredContent.upload.status, "ready");
    const draft = await client.callTool({
      name: "aquakart_create_reel_draft",
      arguments: draftArgs(upload.uploadId),
    });
    assert.equal(draft.isError, undefined, draft.content?.[0]?.text);
    const got = await client.callTool({
      name: "aquakart_get_social_draft",
      arguments: { postId: draft.structuredContent.post.postId },
    });
    assert.equal(got.structuredContent.post.reel.external.language, "en");
    assert.match(got.structuredContent.post.reel.video.url, /social-reels/);
    // No publish or approve without those scopes.
    const publish = await client.callTool({
      name: "aquakart_publish_social_post",
      arguments: { postId: draft.structuredContent.post.postId },
    });
    assert.equal(
      JSON.parse(publish.content[0].text).error.code,
      "INSUFFICIENT_SCOPE",
    );
    assert.ok(!names.some((name) => /approve/.test(name)));
  } finally {
    await t.cleanup();
  }
});

// ---- Real FFmpeg (skipped when ffmpeg/ffprobe aren't installed) -----------

const hasFfmpeg = ["ffmpeg", "ffprobe"].every(
  (bin) => spawnSync(bin, ["-version"], { stdio: "ignore" }).status === 0,
);

test(
  "real FFmpeg: narrated, compliant-audio and silent Reels are branded; landscape refused; pre-branded files kept or encoded without a logo",
  { skip: !hasFfmpeg && "ffmpeg not installed" },
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "reel-ffmpeg-test-"));
    try {
      const make = (name, video, audio, extra = []) => {
        const file = path.join(dir, `${name}.mp4`);
        const args = [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          video,
        ];
        if (audio) args.push("-f", "lavfi", "-i", audio);
        args.push(
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          ...extra,
          ...(audio ? ["-shortest"] : ["-an"]),
          file,
        );
        assert.equal(spawnSync("ffmpeg", args).status, 0, `make ${name}`);
        return file;
      };
      const narrated = make(
        "narrated",
        "testsrc2=size=1080x1920:rate=30:duration=5",
        "sine=frequency=220:sample_rate=44100:duration=5",
        ["-c:a", "aac", "-b:a", "192k"],
      );
      const copy = make(
        "copy",
        "testsrc2=size=720x1280:rate=60:duration=4",
        "sine=frequency=330:sample_rate=48000:duration=4",
        ["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"],
      );
      const silent = make(
        "silent",
        "testsrc2=size=1080x1920:rate=30:duration=4",
        null,
      );
      const landscape = make(
        "landscape",
        "testsrc2=size=1920x1080:rate=30:duration=4",
        null,
      );
      const logo = await sharp({
        create: { width: 300, height: 300, channels: 4, background: "#ffffff" },
      })
        .png()
        .toBuffer();
      const processor = createExternalReelProcessor();
      const outcomes = {};
      for (const [name, file] of Object.entries({ narrated, copy, silent })) {
        const source = await processor.inspectSource(file, {});
        assert.deepEqual(source.problems, [], name);
        const out = await processor.brand(file, {
          plan: source.plan,
          logo,
          widthPercent: 16,
        });
        assert.equal(out.summary.width, 1080);
        assert.equal(out.summary.height, 1920);
        assert.equal(out.summary.fps, 30);
        assert.equal(out.summary.videoCodec, "h264");
        outcomes[name] = out;
      }
      assert.equal(outcomes.narrated.audio, "transcode");
      assert.equal(outcomes.narrated.summary.audioSampleRate, 48000);
      assert.equal(outcomes.copy.audio, "copy");
      assert.equal(outcomes.silent.audio, "none");
      assert.equal(outcomes.silent.summary.hasAudio, false);
      // The logo block is really on the frame (bright logo over the plate).
      // (stats() reads its input, so crop to a buffer first.)
      const patch = await sharp(outcomes.silent.poster)
        .extract({ left: 150, top: 300, width: 40, height: 40 })
        .toBuffer();
      const cover = await sharp(patch).stats();
      assert.ok(
        cover.channels[0].mean > 200,
        "logo pixels present in the cover frame",
      );
      const refused = await processor.inspectSource(landscape, {});
      assert.match(refused.problems.join(" "), /9:16/);

      // Pre-branded: a file that already meets the Reels checks is kept
      // byte for byte; one that doesn't is encoded without any overlay.
      const compliant = path.join(dir, "compliant.mp4");
      await writeFile(compliant, outcomes.narrated.buffer);
      const compliantPlan = (await processor.inspectSource(compliant, {})).plan;
      const kept = await processor.asIs(compliant, { plan: compliantPlan });
      assert.deepEqual(kept.problems, []);
      assert.equal(kept.ok, true);
      assert.equal(kept.sha256, outcomes.narrated.sha256, "unchanged");
      assert.equal(kept.audio, "copy");
      const notCompliant = await processor.asIs(copy, {
        plan: (await processor.inspectSource(copy, {})).plan,
      });
      assert.equal(notCompliant.ok, false, "720x1280 60 fps needs encoding");
      const black = make(
        "black",
        "color=c=black:size=1080x1920:rate=30:duration=4",
        null,
      );
      const blackPlan = (await processor.inspectSource(black, {})).plan;
      const plain = await processor.brand(black, {
        plan: blackPlan,
        logo: null,
      });
      const branded = await processor.brand(black, {
        plan: blackPlan,
        logo,
        widthPercent: 16,
      });
      assert.equal(plain.summary.width, 1080);
      assert.equal(plain.placement, null);
      const meanAt = async (poster) =>
        (
          await sharp(
            await sharp(poster)
              .extract({ left: 150, top: 300, width: 40, height: 40 })
              .toBuffer(),
          ).stats()
        ).channels[0].mean;
      assert.ok((await meanAt(plain.poster)) < 30, "no logo added");
      assert.ok((await meanAt(branded.poster)) > 200, "logo added");
      await writeFile(path.join(dir, "done"), "1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

// ---- YouTube Shorts through MCP ------------------------------------------

const youtubeFor = (t, { connected = true, failUpload = false } = {}) => {
  const calls = { start: 0, bytes: 0 };
  const auth = {
    async publishReadiness() {
      return connected
        ? { ok: true, channelId: "UC_aquakart" }
        : {
            ok: false,
            code: "YOUTUBE_NOT_CONNECTED",
            message: "YouTube isn't connected; connect it in the CRM",
          };
    },
    async accessToken() {
      return "ya29.test";
    },
    async status() {
      return {
        ready: true,
        health: connected ? "connected" : "not_connected",
        connection: connected
          ? { channelId: "UC_aquakart", title: "Aquakart" }
          : null,
      };
    },
  };
  const api = {
    async startUpload(_t, args) {
      calls.start += 1;
      calls.meta = args.metadata;
      if (failUpload)
        throw Object.assign(new Error("bad"), {
          code: "YOUTUBE_REQUEST_FAILED",
        });
      return "https://upload.example/session";
    },
    async uploadBytes(_t, _u, buffer) {
      calls.bytes += 1;
      calls.sent = buffer;
      return {
        done: true,
        video: { id: "yt-1", status: { uploadStatus: "uploaded" } },
      };
    },
    async uploadStatus() {
      return { done: false, next: 0 };
    },
    async getVideo(_t, id) {
      return {
        id,
        status: { uploadStatus: "processed", privacyStatus: "public" },
      };
    },
  };
  const publisher = createYoutubePublisher({
    store: t.store,
    api,
    auth,
    download: async () => Buffer.from("THE-UPLOADED-MP4"),
    clock: t.clock.now,
    log: { log: () => {}, error: () => {} },
  });
  t.social.setYoutube({ auth, publisher });
  const scheduler = createPublishScheduler({
    store: t.store,
    socialTools: t.social,
    config: t.config,
    getSettings: async () => t.settings,
    clock: t.clock.now,
    onPublishStart: async (postId) => {
      const post = await t.store.findSocialPost(postId);
      await publisher.queue(postId, { enabled: youtubeWanted(post) });
    },
    log: { log: () => {}, error: () => {} },
  });
  return { auth, api, calls, publisher, scheduler };
};

test("YouTube via MCP: connections, all three platforms with a pre-branded upload and auto_now publish once each, without approval", async () => {
  const t = await setup();
  try {
    t.settings.social.autoPublish.enabled = true;
    t.social.setPublishKick(async () => {});
    const offline = youtubeFor(t, { connected: false });
    const before = await t.social.getSocialConnections();
    assert.equal(before.youtube.connected, false);
    const sent = await t.ready("VIDEO-ASIS-yt1", { preBranded: true });
    const args = draftArgs(sent.created.upload.uploadId, {
      language: "te",
      platforms: ["instagram", "threads", "youtube"],
      publishMode: "auto_now",
      youtube: {
        title: "Hard water vs soft water",
        tags: ["water softener", "Hyderabad"],
        privacy: "private",
        containsSyntheticMedia: true,
      },
    });
    // Not connected: refused before anything is created.
    await rejects(
      t.social.createReelDraft(args, AUTO),
      "YOUTUBE_NOT_CONNECTED",
    );
    assert.equal(t.store.socialPosts.length, 0);
    assert.ok(offline);

    const yt = youtubeFor(t);
    assert.equal(
      (await t.social.getSocialConnections()).youtube.connected,
      true,
    );
    const created = await t.social.createReelDraft(args, AUTO);
    assert.deepEqual(created.publishMode, { applied: true });
    let post = created.post;
    assert.equal(post.status, "approved");
    assert.equal(post.youtubeOnPublish, true);
    assert.equal(post.threadsOnPublish, true);
    assert.equal(post.youtubeMeta.title, "Hard water vs soft water");
    assert.equal(post.youtubeMeta.language, "te");
    assert.equal(post.reel.external.preBranded, true);
    assert.equal(post.reel.external.overlay.enabled, false, "no CRM overlay");

    await yt.scheduler.publishDue();
    assert.equal(t.graph.calls.publishContainer, 1, "Instagram once");
    assert.equal((await yt.publisher.publishDue()).published, 1);
    post = t.social.view(t.store.socialPosts[0]);
    assert.equal(post.status, "published");
    assert.equal(post.youtube.state, "published");
    assert.equal(post.youtube.url, "https://www.youtube.com/shorts/yt-1");
    assert.equal(yt.calls.meta.snippet.title, "Hard water vs soft water");
    assert.equal(yt.calls.meta.status.privacyStatus, "private");
    // The same stored MP4 as Instagram (the file as uploaded, not re-encoded).
    assert.equal(
      t.store.socialPosts[0].reel.render.video.publicId,
      t.store.socialPosts[0].reel.external.variants.original.publicId,
    );
    // Again: nothing more is uploaded or posted.
    await yt.scheduler.publishDue();
    await yt.publisher.publishDue();
    assert.equal(yt.calls.start, 1);
    assert.equal(t.graph.calls.publishContainer, 1);
  } finally {
    await t.cleanup();
  }
});

test("YouTube via MCP: a YouTube failure leaves Instagram published; retrying YouTube never republishes Instagram; YouTube-only skips Instagram", async () => {
  const t = await setup();
  try {
    t.settings.social.autoPublish.enabled = true;
    t.social.setPublishKick(async () => {});
    const yt = youtubeFor(t, { failUpload: true });
    const sent = await t.ready("VIDEO-ASIS-yt2", { preBranded: true });
    const created = await t.social.createReelDraft(
      draftArgs(sent.created.upload.uploadId, {
        platforms: ["instagram", "youtube"],
        publishMode: "auto_now",
        threads: false,
      }),
      AUTO,
    );
    await yt.scheduler.publishDue();
    await yt.publisher.publishDue();
    let post = t.social.view(t.store.socialPosts[0]);
    assert.equal(post.status, "published", "Instagram is fine");
    assert.equal(post.youtube.state, "failed");
    assert.equal(post.youtube.lastError.code, "YOUTUBE_REQUEST_FAILED");
    assert.equal(t.graph.calls.publishContainer, 1);

    yt.api.startUpload = async () => "https://upload.example/session-2";
    const retried = await t.social.retryYoutube({
      postId: created.post.postId,
    });
    assert.equal(retried.post.youtube.state, "pending");
    await yt.publisher.publishDue();
    await yt.scheduler.publishDue();
    post = t.social.view(t.store.socialPosts[0]);
    assert.equal(post.youtube.state, "published");
    assert.equal(
      t.graph.calls.publishContainer,
      1,
      "Instagram not posted again",
    );

    // YouTube only: no Instagram publish at all.
    const sent3 = await t.ready("VIDEO-ASIS-yt3", { preBranded: true });
    await t.social.createReelDraft(
      draftArgs(sent3.created.upload.uploadId, {
        platforms: ["youtube"],
        publishMode: "auto_now",
      }),
      AUTO,
    );
    await yt.scheduler.publishDue();
    await yt.publisher.publishDue();
    const only = t.social.view(t.store.socialPosts[1]);
    assert.equal(only.status, "published");
    assert.equal(only.youtube.state, "published");
    assert.equal(t.graph.calls.publishContainer, 1, "still one Instagram post");

    // A published post's YouTube settings can't change through MCP.
    await rejects(
      t.social.updateSocialDraft(
        {
          idempotencyKey: "yt-pic",
          postId: only.postId,
          expectedRevision: only.revision,
          youtube: { privacy: "public" },
        },
        AUTO,
      ),
      "SOCIAL_POST_NOT_EDITABLE",
    );
  } finally {
    await t.cleanup();
  }
});
