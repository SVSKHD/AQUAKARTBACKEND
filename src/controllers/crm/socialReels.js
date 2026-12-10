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
  "licenceConfirmed",
];
const AUDIO_EDIT_FIELDS = ["title", "category", "artist", "licence", "notes"];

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
    rerender: respond(async (req, services) => {
      const { post } = await services.reels.rerender(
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
