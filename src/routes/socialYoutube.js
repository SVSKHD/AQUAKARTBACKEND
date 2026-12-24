import express from "express";
import { requirePermission } from "../middleware/permissions.js";
import { crmReturnUrl } from "../social/meta/oauth.js";
import { YoutubeAuthError } from "../social/youtube/auth.js";

// Connect YouTube (Google OAuth) from the CRM. docs/SOCIAL_YOUTUBE.md.
//
//   GET  /v1/social/youtube/callback    public; Google redirects here
//                                       (YOUTUBE_REDIRECT_URI). Mounted
//                                       before the request logger: ?code&state
//                                       never reach access logs.
//   GET  /v1/social/youtube/authorize   settings.manage. JSON { authorizeUrl }
//                                       (Accept: application/json or
//                                       ?format=json), otherwise a 302.
//   GET  /v1/social/youtube/status      settings.read. Channel and health.
//   POST /v1/social/youtube/test        settings.manage. Refresh + read channel.
//   POST /v1/social/youtube/disconnect  settings.manage. Revokes the token and
//                                       removes it from aqua-env.
// No response ever contains a token.

const loadDefault = async () => {
  const { youtubeServices } = await import("../social/youtube/services.js");
  return (await youtubeServices()).auth;
};

const sendError = (res, error) => {
  if (error instanceof YoutubeAuthError)
    return res.status(error.status).json({
      success: false,
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  console.error(
    JSON.stringify({
      scope: "youtube-oauth",
      event: "error",
      name: error?.name,
    }),
  );
  return res
    .status(500)
    .json({ success: false, code: "UNEXPECTED", message: "Unexpected error" });
};

export const createYoutubeCallbackRouter = ({ getAuth = loadDefault } = {}) => {
  const router = express.Router();
  router.get("/callback", async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    try {
      const auth = await getAuth();
      const { location } = await auth.handleCallback(req.query);
      return res.redirect(302, location);
    } catch (error) {
      console.error(
        JSON.stringify({
          scope: "youtube-oauth",
          event: "callback_error",
          name: error?.name,
        }),
      );
      return res.redirect(
        302,
        crmReturnUrl(null, {
          meta: "error",
          reason: "unexpected",
          platform: "youtube",
        }),
      );
    }
  });
  return router;
};

export const createYoutubeRouter = ({
  getAuth = loadDefault,
  guard = requirePermission,
} = {}) => {
  const router = express.Router();

  router.get("/authorize", ...guard("settings.manage"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const auth = await getAuth();
      const result = await auth.authorize({
        userId: req.user?._id,
        returnTo: req.query.returnTo || req.get("origin"),
      });
      const wantsJson =
        req.query.format === "json" || req.accepts(["html", "json"]) === "json";
      if (wantsJson) return res.json({ success: true, ...result });
      return res.redirect(302, result.authorizeUrl);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get("/status", ...guard("settings.read"), async (req, res) => {
    try {
      const auth = await getAuth();
      return res.json({ success: true, status: await auth.status() });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post("/test", ...guard("settings.manage"), async (req, res) => {
    try {
      const auth = await getAuth();
      return res.json({ success: true, status: await auth.test() });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post("/disconnect", ...guard("settings.manage"), async (req, res) => {
    try {
      const auth = await getAuth();
      const result = await auth.disconnect({ actorId: req.user?._id || null });
      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, error);
    }
  });

  return router;
};

export const youtubeCallbackRoutes = createYoutubeCallbackRouter();
export default createYoutubeRouter();
