import { ctxOf, sendError } from "./socialPosts.js";

// AQUACRM Social Posts: Audio Library, Reel settings/rendering and
// publishing instructions (Publish now / Schedule / Cancel). Business rules
// live in src/social; this only maps HTTP to them. Mounted with the social
// post routes at /v1/crm/social-posts.

const AUDIO_FIELDS = [
  "publicId",
  "title",
  "category",
  "artist",
  "licence",
  "notes",
  "tags",
  "licenceConfirmed",
];
const AUDIO_EDIT_FIELDS = [
  "title",
  "category",
  "artist",
  "licence",
  "notes",
  "tags",
];
const AUDIO_IMPORT_FIELDS = [...AUDIO_FIELDS.slice(1), "url"];

const pick = (body, keys) =>
  Object.fromEntries(
    keys
      .filter((key) => body?.[key] !== undefined)
      .map((key) => [key, body[key]]),
  );

export const createSocialReelController = ({
  getServices,
  resolveOrigins = async (views) => views,
  log = console,
}) => {
  const respond =
    (fn, status = 200) =>
    async (req, res) => {
      try {
        const services = await getServices();
        const result = await fn(req, services);
        const code = typeof status === "function" ? status(result) : status;
        return res.status(code).json({ success: true, ...result });
      } catch (caught) {
        return sendError(res, caught, log);
      }
    };
  // A post result as the CRM's social post view (with origin, Reel audio
  // and publish blockers).
  const postResult = async (services, post, extra = {}) => {
    const view = services.socialTools.view(post);
    await resolveOrigins([view]);
    await services.decorate([view]);
    return { post: view, ...extra };
  };
  const idParam = (req) => String(req.params.id || "");

  return {
    audioList: respond((req, { audioLibrary }) =>
      audioLibrary.list({
        category: req.query.category ? String(req.query.category) : undefined,
        q: req.query.q ? String(req.query.q) : undefined,
      }),
    ),
    audioUploadSignature: respond((_req, { audioLibrary }) =>
      audioLibrary.createUploadSignature(),
    ),
    audioRegister: respond(
      (req, { audioLibrary }) =>
        audioLibrary.register(pick(req.body, AUDIO_FIELDS), ctxOf(req)),
      (result) => (result.alreadyExists ? 200 : 201),
    ),
    audioImport: respond(
      (req, { audioLibrary }) =>
        audioLibrary.importFromUrl(
          pick(req.body, AUDIO_IMPORT_FIELDS),
          ctxOf(req),
        ),
      (result) => (result.alreadyExists ? 200 : 201),
    ),
    audioRecommend: respond(async (req, { audioLibrary }) => ({
      recommendations: await audioLibrary.recommend({
        topic: String(req.query.topic || "").slice(0, 300),
        limit: Math.min(10, Math.max(1, Number(req.query.limit) || 5)),
      }),
    })),
    audioHealth: respond((_req, { audioLibrary }) => audioLibrary.health()),
    audioMigrate: respond((req, { audioLibrary }) =>
      audioLibrary.migrateToAureon(
        { dryRun: req.body?.dryRun !== false, limit: req.body?.limit },
        ctxOf(req),
      ),
    ),
    audioReleaseCloudinary: respond((req, { audioLibrary }) =>
      audioLibrary.releaseCloudinaryCopies(
        { dryRun: req.body?.dryRun !== false, limit: req.body?.limit },
        ctxOf(req),
      ),
    ),
    audioUpdate: respond((req, { audioLibrary }) =>
      audioLibrary.update(
        String(req.params.audioId || ""),
        pick(req.body, AUDIO_EDIT_FIELDS),
        ctxOf(req),
      ),
    ),
    audioRemove: respond((req, { audioLibrary }) =>
      audioLibrary.remove(String(req.params.audioId || ""), ctxOf(req)),
    ),

    saveReel: respond(async (req, services) => {
      const { post, unchanged } = await services.reels.saveReel(
        {
          postId: idParam(req),
          expectedRevision: req.body?.expectedRevision,
          config: req.body?.config,
        },
        ctxOf(req),
      );
      return postResult(services, post, { unchanged: Boolean(unchanged) });
    }),
    // Slide Reels: previews of unsaved slides (nothing saved), a new
    // picture for one slide, and the single ⇄ slides switch.
    previewSlides: respond((req, { slides }) =>
      slides.preview({
        postId: idParam(req),
        slides: req.body?.slides,
        transition: req.body?.transition,
      }),
    ),
    slideArt: respond(async (req, services) => {
      const { post, unchanged, art, check } =
        await services.slides.changeSlideArt(
          {
            postId: idParam(req),
            expectedRevision: req.body?.expectedRevision,
            slideId: String(req.params.slideId || ""),
            source: req.body?.source,
            scene: req.body?.scene,
            requestId: req.body?.requestId,
          },
          ctxOf(req),
        );
      return postResult(services, post, {
        unchanged: Boolean(unchanged),
        art,
        check,
      });
    }),
    reelMode: respond(async (req, services) => {
      const { post, unchanged } = await services.slides.switchMode(
        {
          postId: idParam(req),
          expectedRevision: req.body?.expectedRevision,
          mode: req.body?.mode,
        },
        ctxOf(req),
      );
      return postResult(services, post, { unchanged: Boolean(unchanged) });
    }),
    rerender: respond(async (req, services) => {
      const { post } = await services.reels.rerender(
        { postId: idParam(req), expectedRevision: req.body?.expectedRevision },
        ctxOf(req),
      );
      return postResult(services, post);
    }),
    // Post as a picture, no video (4:5 version of Reel artwork when needed).
    usePicture: respond(async (req, services) => {
      const { post } = await services.reels.usePicture(
        { postId: idParam(req), expectedRevision: req.body?.expectedRevision },
        ctxOf(req),
      );
      return postResult(services, post);
    }),
    removeReel: respond(async (req, services) => {
      const { post } = await services.reels.removeReel(
        {
          postId: idParam(req),
          expectedRevision:
            req.body?.expectedRevision || req.query.expectedRevision,
        },
        ctxOf(req),
      );
      return postResult(services, post);
    }),

    researchSeo: respond(async (req, services) => {
      const post = await services.researchPost(idParam(req));
      return postResult(services, post);
    }),
    storyOption: respond(async (req, services) => {
      const post = await services.setStoryOnPublish(
        idParam(req),
        req.body?.enabled === undefined ? null : req.body.enabled,
      );
      return postResult(services, post);
    }),
    retryStory: respond(async (req, services) => {
      const post = await services.stories.retry(idParam(req));
      return postResult(services, post);
    }),
    threadsOption: respond(async (req, services) => {
      const post = await services.setThreadsOnPublish(
        idParam(req),
        req.body?.enabled === undefined ? null : req.body.enabled,
      );
      return postResult(services, post);
    }),
    retryThreads: respond(async (req, services) => {
      const post = await services.threads.retry(idParam(req));
      return postResult(services, post);
    }),
    skipThreads: respond(async (req, services) => {
      const post = await services.threads.skip(idParam(req));
      return postResult(services, post);
    }),
    // YouTube Shorts: the tick and metadata (before the upload), then
    // Try again / Skip (Instagram and Threads are never touched).
    youtubeOptions: respond(async (req, services) => {
      const post = await services.setYoutubeOptions(idParam(req), {
        enabled: req.body?.enabled,
        meta: req.body?.youtube,
        expectedRevision: req.body?.expectedRevision,
      });
      return postResult(services, post);
    }),
    retryYoutube: respond(async (req, services) => {
      const post = await services.youtube.retry(idParam(req));
      return postResult(services, post);
    }),
    skipYoutube: respond(async (req, services) => {
      const post = await services.youtube.skip(idParam(req));
      return postResult(services, post);
    }),
    schedule: respond(async (req, services) => {
      const { post } = await services.scheduler.schedule(
        {
          postId: idParam(req),
          expectedRevision: req.body?.expectedRevision,
          at: req.body?.at ?? null,
        },
        ctxOf(req),
      );
      return postResult(services, post);
    }),
    // Imported Reels: the server's logo + aquakart.co.in overlay on or off
    // (switches between the stored versions; nothing is re-rendered).
    reelOverlay: respond(async (req, services) => {
      const { post, changed } = await services.socialTools.setReelOverlay(
        {
          postId: idParam(req),
          enabled: req.body?.enabled,
          expectedRevision: req.body?.expectedRevision,
        },
        ctxOf(req),
      );
      return postResult(services, post, { changed });
    }),
    // An automatic post back to manual approval.
    manualPublishing: respond(async (req, services) => {
      const { post } = await services.socialTools.setManualPublishing(
        { postId: idParam(req), expectedRevision: req.body?.expectedRevision },
        ctxOf(req),
      );
      return postResult(services, post);
    }),
    cancelSchedule: respond(async (req, services) => {
      const { post } = await services.scheduler.cancel(
        {
          postId: idParam(req),
          expectedRevision:
            req.body?.expectedRevision || req.query.expectedRevision,
        },
        ctxOf(req),
      );
      return postResult(services, post);
    }),
  };
};
