import { AquaEnvError } from "../../services/aquaEnv.js";
import { writeAudit } from "../../services/audit.js";
import {
  ContentSettingsError,
  SECRETS,
  contentSettings,
} from "../../content/settings.js";
import { PROVIDER_TESTS } from "../../content/providers/index.js";
import { BoardError, createContentBoard } from "../../content/board.js";
import {
  createJobActions,
  runScheduledJobDefault,
} from "../../content/jobActions.js";
import { createBannerRequests } from "../../content/banners.js";
import { createImageStudio } from "../../content/studio.js";
import { createBlogRepo } from "../../content/channels/blog/repo.js";
import { createMongoContentStore } from "../../content/queue/mongoStore.js";
import { createDefaultImageService } from "../../content/images/index.js";
import { PROVIDER_SIZES, QUALITIES } from "../../content/images/pricing.js";

// CRM "Content Automation" configuration. Secrets are write-only: responses
// carry masked values, and the audit log records names, never values.
export const createContentAutomationController = ({
  settings = contentSettings,
  tests = PROVIDER_TESTS,
  audit = writeAudit,
  board = createContentBoard({ settingsService: settings }),
  actions = createJobActions({ settingsService: settings }),
  banners = createBannerRequests({
    repo: createBlogRepo(),
    store: createMongoContentStore(),
    settingsService: settings,
    runScheduledJob: (key, by) => runScheduledJobDefault(key, by),
  }),
  images = createDefaultImageService({
    getSettings: () => settings.getContentSettings(),
    getSecret: (name) => settings.getSecret(name),
  }),
  studio = createImageStudio({
    store: createMongoContentStore(),
    settingsService: settings,
    imageService: images,
    runScheduledJob: (key, by) => runScheduledJobDefault(key, by),
  }),
} = {}) => {
  const actorOf = (req) =>
    req.user?.name ||
    req.user?.email ||
    (req.user?._id ? String(req.user._id) : null);

  // Retry / skip / run now on one job; audited, never publishes.
  const jobAction = (name, auditAction) => async (req, res) => {
    try {
      const key = req.params.key;
      const result = await actions[name](key, {
        seenStatus:
          typeof req.body?.status === "string" ? req.body.status : undefined,
        actor: actorOf(req),
        userId: req.user?._id,
      });
      await audit({
        req,
        action: auditAction,
        resourceType: "content-job",
        resourceId: key,
        metadata: { status: result.job?.status, run: result.run || null },
      });
      return res.json({ success: true, data: result });
    } catch (error) {
      return fail(res, error);
    }
  };

  const fail = (res, error) => {
    if (
      error instanceof ContentSettingsError ||
      error instanceof AquaEnvError ||
      error instanceof BoardError
    )
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
    console.error("content-automation request failed:", error?.message);
    return res.status(500).json({
      success: false,
      code: "SERVER_ERROR",
      message: "Request failed",
    });
  };

  const view = async () => {
    const info = await settings.getContentSettingsInfo();
    return {
      settings: info.settings,
      stored: info.stored,
      updatedAt: info.updatedAt ?? null,
      secrets: await settings.secretStatus(),
    };
  };

  return {
    get: async (_req, res) => {
      try {
        return res.json({ success: true, data: await view() });
      } catch (error) {
        return fail(res, error);
      }
    },

    update: async (req, res) => {
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const patch = body.settings ?? body;
        const { previous, settings: next } = await settings.saveContentSettings(
          patch,
          req.user?._id ?? null,
        );
        await audit({
          req,
          action: "content_automation.settings.update",
          resourceType: "content-automation",
          resourceId: "settings",
          before: previous,
          after: next,
        });
        return res.json({ success: true, data: await view() });
      } catch (error) {
        return fail(res, error);
      }
    },

    setSecret: async (req, res) => {
      try {
        const { name } = req.params;
        const result = await settings.setSecret(
          name,
          req.body?.value,
          req.user?._id ?? null,
        );
        await audit({
          req,
          action: "content_automation.secret.set",
          resourceType: "content-automation",
          resourceId: name,
          metadata: { created: result.created, envKey: SECRETS[name]?.envKey },
        });
        return res.json({ success: true, data: await view() });
      } catch (error) {
        return fail(res, error);
      }
    },

    removeSecret: async (req, res) => {
      try {
        const { name } = req.params;
        await settings.removeSecret(name);
        await audit({
          req,
          action: "content_automation.secret.remove",
          resourceType: "content-automation",
          resourceId: name,
          metadata: { envKey: SECRETS[name]?.envKey },
        });
        return res.json({ success: true, data: await view() });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Slot board: one day's jobs (default today) and the spare posts.
    jobs: async (req, res) => {
      try {
        return res.json({
          success: true,
          data: await board.list({ date: req.query?.date || undefined }),
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    jobDetail: async (req, res) => {
      try {
        return res.json({
          success: true,
          data: await actions.detail(req.params.key),
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    retryJob: jobAction("retry", "content_automation.job.retry"),
    skipJob: jobAction("skip", "content_automation.job.skip"),
    runJobNow: jobAction("runNow", "content_automation.job.run_now"),

    // "Check now" (watchdog) / "Run blog job now" (dispatcher).
    runScheduled: async (req, res) => {
      try {
        const result = await actions.runScheduled(req.params.name, {
          actor: actorOf(req),
          userId: req.user?._id,
        });
        await audit({
          req,
          action: "content_automation.run",
          resourceType: "content-automation",
          resourceId: req.params.name,
          metadata: result,
        });
        return res.json({ success: true, data: result });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Drafts without a title image (for "Add images to drafts").
    bannerCandidates: async (req, res) => {
      try {
        return res.json({
          success: true,
          data: await banners.candidates({
            page: req.query?.page,
            limit: req.query?.limit,
            status: req.query?.status,
          }),
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Queues a Claude banner for each chosen image-less draft.
    requestBanners: async (req, res) => {
      try {
        const result = await banners.request(req.body?.blogIds, {
          actor: actorOf(req),
          userId: req.user?._id,
          // Only a literal true: banners for live blogs are an explicit choice.
          allowPublished: req.body?.allowPublished === true,
        });
        await audit({
          req,
          action: "content_automation.banners.request",
          resourceType: "content-automation",
          resourceId: "banners",
          metadata: {
            queued: result.queued.map((q) => q.blogId),
            live: result.queued.filter((q) => q.live).map((q) => q.blogId),
            skipped: result.skipped,
          },
        });
        return res.json({ success: true, data: result });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Image studio: the queue of on-demand posts, newest first.
    studioJobs: async (req, res) => {
      try {
        return res.json({
          success: true,
          data: await studio.list({ limit: req.query?.limit }),
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    // "Generate": queues Claude concept -> GPT Image photo -> logo ->
    // Instagram draft. One paid picture; the same requestId never queues
    // twice.
    studioGenerate: async (req, res) => {
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const result = await studio.request(
          {
            requestId: body.requestId,
            topic: body.topic,
            blogId: body.blogId,
            note: body.note,
          },
          { actor: actorOf(req), userId: req.user?._id },
        );
        if (result.created)
          await audit({
            req,
            action: "content.studio.generate",
            resourceType: "content-job",
            resourceId: result.job?.key,
            metadata: {
              topic: result.job?.topic || null,
              blogId: result.job?.blogId || null,
              estimateUsd: result.estimateUsd ?? null,
            },
          });
        return res.status(result.created ? 201 : 200).json({
          success: true,
          data: result,
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    // A new job from a finished one (same concept or new concept).
    studioRequeue: async (req, res) => {
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const result = await studio.requeue(
          req.params.key,
          { mode: body.mode, requestId: body.requestId },
          { actor: actorOf(req), userId: req.user?._id },
        );
        if (result.created)
          await audit({
            req,
            action: "content.studio.requeue",
            resourceType: "content-job",
            resourceId: result.job?.key,
            metadata: {
              from: req.params.key,
              mode: body.mode,
              estimateUsd: result.estimateUsd ?? null,
            },
          });
        return res.status(result.created ? 201 : 200).json({
          success: true,
          data: result,
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Paid image generation: provider status, application-side budget (not
    // the OpenAI balance) and the latest requests. Never returns the key.
    imageStatus: async (req, res) => {
      try {
        const limit = Math.min(Number(req.query.limit) || 30, 100);
        const [status, usage] = await Promise.all([
          images.validateConfig(),
          images.listUsage({ limit }),
        ]);
        return res.json({ success: true, data: { ...status, usage } });
      } catch (error) {
        return fail(res, error);
      }
    },

    imageEstimate: async (req, res) => {
      const size = String(req.query.size || "1024x1024");
      const quality = req.query.quality ? String(req.query.quality) : undefined;
      if (
        !PROVIDER_SIZES.includes(size) ||
        (quality && !QUALITIES.includes(quality))
      )
        return res.status(400).json({
          success: false,
          code: "INVALID_REQUEST",
          message: `size must be one of ${PROVIDER_SIZES.join(", ")}; quality one of ${QUALITIES.join(", ")}`,
        });
      try {
        const data = await images.estimate({
          size,
          quality,
          premium: req.query.premium === "true",
          prompt: "x".repeat(
            Math.min(Number(req.query.promptChars) || 800, 32000),
          ),
        });
        return res.json({ success: true, data });
      } catch (error) {
        if (error?.code === "PREMIUM_DISABLED")
          return res
            .status(409)
            .json({ success: false, code: error.code, message: error.message });
        return fail(res, error);
      }
    },

    // An uncertain (maybe billed) request blocks a repeat until a person
    // checks OpenAI's usage page and resolves it here.
    resolveImage: async (req, res) => {
      try {
        const row = await images.resolve(req.params.key, { by: actorOf(req) });
        if (!row)
          return res.status(409).json({
            success: false,
            code: "NOT_RESOLVABLE",
            message:
              "Only uncertain or unstored image requests can be resolved",
          });
        await audit({
          req,
          action: "content.image.resolve",
          resourceType: "content-image",
          resourceId: req.params.key,
          metadata: { status: row.status },
        });
        return res.json({ success: true, data: row });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Sets the application's spent figure to what OpenAI's billing shows.
    reconcileImages: async (req, res) => {
      const spentUsd = Number(req.body?.spentUsd);
      const note =
        typeof req.body?.note === "string" ? req.body.note.slice(0, 300) : "";
      if (!Number.isFinite(spentUsd) || spentUsd < 0 || spentUsd > 10000)
        return res.status(400).json({
          success: false,
          code: "INVALID_VALUE",
          message: "spentUsd must be a number between 0 and 10000",
          details: { spentUsd: "Enter the amount OpenAI shows as used" },
        });
      try {
        const budget = await images.reconcile({
          spentUsd,
          note,
          by: actorOf(req),
        });
        await audit({
          req,
          action: "content.image.reconcile",
          resourceType: "content-image-budget",
          resourceId: "openai",
          metadata: { spentUsd, note },
        });
        return res.json({ success: true, data: budget });
      } catch (error) {
        return fail(res, error);
      }
    },

    testProvider: async (req, res) => {
      const { provider } = req.params;
      const run = Object.hasOwn(tests, provider) ? tests[provider] : null;
      if (!run)
        return res.status(404).json({
          success: false,
          code: "UNKNOWN_PROVIDER",
          message: `Unknown provider "${provider}"`,
        });
      try {
        const result = await run({
          getSecret: (name) => settings.getSecret(name),
          getContentSettings: () => settings.getContentSettings(),
        });
        return res.json({ success: true, data: result });
      } catch (error) {
        return fail(res, error);
      }
    },
  };
};

export default createContentAutomationController();
