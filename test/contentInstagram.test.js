import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createContentDispatcher } from "../src/content/dispatcher.js";
import {
  computeSquareLayout,
  intersects,
  renderSquareBanner,
} from "../src/content/lib/banner.js";
import {
  instagramSquareChannel,
  squareBrandStage,
  squareCheckStage,
  squareDraftStage,
  squareImageStage,
  squarePlanStage,
  squareWriteStage,
} from "../src/content/channels/instagram/stages.js";
import { createSocialDraftFacade } from "../src/content/channels/blog/deps.js";
import { CONTENT_CHANNELS } from "../src/content/channels/index.js";
import {
  blogSettings,
  fakeUploader,
  logoPng,
  pngOf,
} from "./support/contentBlogFakes.js";
import {
  createMemoryStore,
  fixedSettings,
  okStages,
  quietLog,
} from "./support/contentQueueFakes.js";

// Instagram square posts: after a slot's blog draft, the same banner as a
// 1000x1000 Instagram DRAFT with a Claude caption, for staff approval.

const NOW = Date.parse("2026-12-05T04:00:00.000Z"); // 09:30 IST

const BANNER = {
  eyebrow: "Water purifier guide",
  headline: "RO Service Charges in Hyderabad: What Affects the Price",
  subline: "Know what changes the cost before you call a technician",
};

const CAPTION =
  "Wondering why RO service costs differ across Hyderabad?\n\nYour water source, filter age and the parts needed all change the bill.\nAsk for a written quote split into visit, labour and parts.\n\nFollow @aquakart.co.in for more water tips.\n#WaterPurifier #ROService #Hyderabad #AquaKart";

const dispatcherWith = (settings) => {
  const store = createMemoryStore();
  const dispatcher = createContentDispatcher({
    store,
    settingsService: { getContentSettings: async () => settings },
    channels: {
      blog: { name: "blog", stages: okStages() },
      instagram_square: { name: "instagram_square", stages: okStages() },
    },
    owner: "test-owner",
    clock: () => NOW,
    log: quietLog,
  });
  return { store, dispatcher };
};

test("the Instagram channel is registered", () => {
  assert.equal(CONTENT_CHANNELS.instagram_square, instagramSquareChannel);
});

test("a drafted slot queues one Instagram draft job from its banner", async () => {
  const { store, dispatcher } = dispatcherWith(
    fixedSettings({ instagram: { squareDrafts: true } }),
  );
  await dispatcher.run();
  const ig = store.jobs.find((j) => j.key === "2026-12-05:ig-afternoon");
  assert.ok(ig, "Instagram job queued");
  assert.equal(ig.kind, "social");
  assert.equal(ig.channel, "instagram_square");
  assert.equal(ig.sourceJob, "2026-12-05:afternoon");
  assert.equal(String(ig.blog), "blog1");
  // Run again: still one job for the slot.
  await dispatcher.run();
  assert.equal(
    store.jobs.filter((j) => j.key === "2026-12-05:ig-afternoon").length,
    1,
  );
});

test("no Instagram job when the switch is off", async () => {
  const { store, dispatcher } = dispatcherWith(
    fixedSettings({ instagram: { squareDrafts: false } }),
  );
  await dispatcher.run();
  assert.equal(store.jobs.filter((j) => j.kind === "social").length, 0);
});

test("the square layout keeps the logo zone clear and fits the canvas", () => {
  const layout = computeSquareLayout({
    logoWidth: 160,
    logoHeight: 52,
    clearSpaceRatio: 0.25,
  });
  assert.ok(!intersects(layout.logoZone, layout.text));
  assert.ok(!intersects(layout.logoZone, layout.art));
  assert.ok(!intersects(layout.text, layout.art));
  assert.ok(layout.art.y + layout.art.height <= 1000);
});

test("the square banner renders as a 1000x1000 JPEG with the real logo", async () => {
  const out = await renderSquareBanner({
    illustration: await pngOf("#0EA5C6", 800),
    logo: await logoPng(),
    ...BANNER,
    widthPercent: 16,
    clearSpaceRatio: 0.25,
  });
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.width, 1000);
  assert.equal(meta.height, 1000);
  assert.equal(meta.format, "jpeg");
  assert.ok(out.bytes < 700 * 1024);
  for (const box of out.layout.text)
    assert.ok(!intersects(box, out.layout.logoZone));
});

const ILLUSTRATION = { instagram: { imageSource: "blog_illustration" } };

const source = (over = {}) => ({
  job: {
    key: "2026-12-05:afternoon",
    status: "drafted",
    draftBy: new Date("2026-12-05T06:30:00Z"),
    ...over,
  },
  outputs: {
    write: {
      blog: { title: "RO Service Charges Hyderabad", shortDescription: "x" },
      primaryKeyword: "RO service charges Hyderabad",
      banner: { ...BANNER, scene: "a technician" },
    },
    image: { provider: "svg", url: "https://res.cloudinary.com/demo/raw.png" },
    draft: { blogId: "blog1" },
  },
});

test("plan reuses the slot's banner and stops for good without a drafted source", async () => {
  const job = { sourceJob: "2026-12-05:afternoon" };
  const ok = await squarePlanStage({
    job,
    settings: ILLUSTRATION,
    deps: { sourceJobs: { load: async () => source() } },
  });
  assert.equal(
    ok.output.illustrationUrl,
    "https://res.cloudinary.com/demo/raw.png",
  );
  assert.equal(ok.output.banner.headline, BANNER.headline);
  assert.equal(ok.output.scheduledFor, "2026-12-05T06:30:00.000Z");
  await assert.rejects(
    squarePlanStage({ job, deps: { sourceJobs: { load: async () => null } } }),
    (e) => e.code === "SOURCE_NOT_FOUND" && e.retryable === false,
  );
  await assert.rejects(
    squarePlanStage({
      job,
      deps: {
        sourceJobs: { load: async () => source({ status: "failed:draft" }) },
      },
    }),
    (e) => e.code === "SOURCE_NOT_DRAFTED",
  );
});

test("write asks Claude for a caption and rejects one Instagram would refuse", async () => {
  const plan = (
    await squarePlanStage({
      job: { sourceJob: "k" },
      settings: ILLUSTRATION,
      deps: { sourceJobs: { load: async () => source() } },
    })
  ).output;
  const prompts = [];
  const claude = (caption) => async (args) => {
    prompts.push(args.prompt);
    return {
      data: { caption, altText: "Square banner about RO service charges" },
      model: "m",
      usage: {},
    };
  };
  const good = await squareWriteStage({
    outputs: { plan },
    deps: { claudeJson: claude(CAPTION) },
  });
  assert.equal(good.output.caption, CAPTION);
  assert.match(prompts[0], /No links or URLs/);
  const tooMany = `${"Tip line. ".repeat(10)}\n${Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(" ")}`;
  await assert.rejects(
    squareWriteStage({
      outputs: { plan },
      deps: { claudeJson: claude(tooMany) },
    }),
    (e) => e.code === "INVALID_CAPTION" && e.retryable !== false,
  );
});

test("image reuses the slot's illustration; brand and check make a valid square", async () => {
  const plan = (
    await squarePlanStage({
      job: { sourceJob: "k" },
      settings: ILLUSTRATION,
      deps: { sourceJobs: { load: async () => source() } },
    })
  ).output;
  const image = await squareImageStage({ outputs: { plan } });
  assert.equal(image.output.url, plan.illustrationUrl);
  assert.equal(image.output.reused, true);

  const uploader = fakeUploader();
  const illustration = await pngOf("#0EA5C6", 800);
  const logo = await logoPng();
  const brand = await squareBrandStage({
    outputs: { plan, image: image.output, write: { banner: plan.banner } },
    settings: blogSettings(),
    deps: {
      checkFonts: async () => ({ ok: true, missing: [] }),
      download: async () => illustration,
      loadLogo: async () => logo,
      uploader,
    },
  });
  assert.equal(brand.output.width, 1000);
  assert.match(uploader.uploads[0].publicId, /^aquakart\/content\/square\//);
  assert.equal(brand.asset.mimeType, "image/jpeg");

  const check = await squareCheckStage({
    outputs: { brand: brand.output, write: { caption: CAPTION } },
  });
  assert.equal(check.output.ok, true);
});

test("draft stores the square and creates an Instagram DRAFT only", async () => {
  const created = [];
  const deps = {
    download: async () => Buffer.from("jpeg"),
    drafts: { uploadBanner: async () => ({ media: { mediaId: "m1" } }) },
    social: {
      createDraft: async (args) => {
        created.push(args);
        return {
          post: { postId: "p1", status: "draft", image: { imageUrl: "u" } },
        };
      },
    },
  };
  const outputs = {
    plan: {
      sourceJob: "2026-12-05:afternoon",
      blogId: "blog1",
      title: "RO Service Charges Hyderabad",
      scheduledFor: "2026-12-05T06:30:00.000Z",
      illustrationProvider: "svg",
      illustrationModel: "claude-haiku-5-5",
    },
    write: {
      caption: CAPTION,
      altText: "A square banner",
      model: "claude-haiku-5-5",
    },
    brand: {
      url: "https://res.cloudinary.com/demo/sq.jpg",
      sha256: "e".repeat(64),
    },
    image: { provider: "svg", model: "claude-haiku-5-5" },
  };
  const result = await squareDraftStage({
    job: { key: "2026-12-05:ig-afternoon", attempts: 0 },
    outputs,
    deps,
  });
  assert.equal(result.output.postId, "p1");
  assert.equal(result.output.status, "draft");
  assert.deepEqual(created[0].platforms, ["instagram"]);
  assert.equal(created[0].mediaId, "m1");
  assert.equal(created[0].caption, CAPTION);
  assert.equal(created[0].scheduledFor, "2026-12-05T06:30:00.000Z");
  assert.deepEqual(created[0].origin, {
    imageProvider: "svg",
    imageModel: "claude-haiku-5-5",
    captionModel: "claude-haiku-5-5",
    contentJob: "2026-12-05:afternoon",
    blogId: "blog1",
  });

  deps.social.createDraft = async () => ({
    post: { postId: "p1", status: "published" },
  });
  await assert.rejects(
    squareDraftStage({ job: { key: "k", attempts: 0 }, outputs, deps }),
    (e) => e.code === "READBACK_FAILED",
  );
});

test("the social client can only create and read drafts", async () => {
  const calls = [];
  const socialTools = new Proxy(
    {},
    {
      get: (_t, name) => async (args, ctx) => {
        calls.push({ name, args, ctx });
        return { post: { postId: "p", status: "draft" } };
      },
    },
  );
  const facade = createSocialDraftFacade(socialTools);
  assert.deepEqual(Object.keys(facade).sort(), ["createDraft", "getDraft"]);
  assert.ok(Object.isFrozen(facade));
  await facade.createDraft({ idempotencyKey: "k" });
  assert.equal(calls[0].name, "createSocialDraft");
  assert.equal(calls[0].ctx.auth.clientId, "content-automation");
  assert.ok(!calls[0].ctx.auth.scopes.some((s) => /publish|review/.test(s)));
  assert.equal(calls[0].ctx.origin, undefined);

  // The origin goes in the context, not the MCP arguments.
  await facade.createDraft({
    idempotencyKey: "k2",
    origin: { imageProvider: "gemini" },
  });
  assert.deepEqual(calls[1].ctx.origin, { imageProvider: "gemini" });
  assert.equal(calls[1].args.origin, undefined);
  assert.equal(calls[1].ctx.reelArtwork, undefined);

  // Reel artwork is allowed only through the context, never as an argument.
  await facade.createDraft({ idempotencyKey: "k3", reelArtwork: true });
  assert.equal(calls[2].ctx.reelArtwork, true);
  assert.equal(calls[2].args.reelArtwork, undefined);
});
