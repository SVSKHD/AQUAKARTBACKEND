import express from "express";
import { requirePermission } from "../middleware/permissions.js";
import { readMetaWebhookConfig } from "../social/meta/config.js";
import {
  createMetaOAuth,
  crmReturnUrl,
  MetaOAuthError,
} from "../social/meta/oauth.js";

// Meta OAuth for connecting Instagram (later Facebook/Threads) from the CRM.
//
//   GET  /v1/social/meta/callback   public; Meta redirects here
//                                   (META_REDIRECT_URI). Mounted before the
//                                   request logger: ?code&state never reach
//                                   access logs.
//   GET  /v1/social/meta/authorize  settings.manage. JSON { authorizeUrl }
//                                   for the CRM (Accept: application/json or
//                                   ?format=json), otherwise a 302 to Meta.
//   GET  /v1/social/meta/status     settings.read. Connection status.
//   POST /v1/social/meta/test       settings.manage. Checks the stored token.

let defaultService;
const loadDefaultService = async () => {
  if (defaultService) return defaultService;
  const [
    { default: State },
    { default: Connection },
    { aquaEnvStore },
    { loadInstagramConfig },
  ] = await Promise.all([
    import("../models/social/metaOAuthState.js"),
    import("../models/social/socialConnection.js"),
    import("../services/aquaEnv.js"),
    import("../services/mcp/config.js"),
  ]);
  defaultService = createMetaOAuth({
    getConfig: () => readMetaWebhookConfig(),
    getInstagramConfig: () => loadInstagramConfig(),
    State,
    Connection,
    envStore: aquaEnvStore,
  });
  return defaultService;
};

const sendError = (res, error) => {
  if (error instanceof MetaOAuthError)
    return res.status(error.status).json({
      success: false,
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  console.error(
    JSON.stringify({ scope: "meta-oauth", event: "error", name: error?.name }),
  );
  return res
    .status(500)
    .json({ success: false, code: "UNEXPECTED", message: "Unexpected error" });
};

export const createMetaOAuthCallbackRouter = ({
  getService = loadDefaultService,
} = {}) => {
  const router = express.Router();
  router.get("/callback", async (req, res) => {
    // The code must not leak through Referer to the CRM page.
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    try {
      const service = await getService();
      const { location } = await service.handleCallback(req.query);
      return res.redirect(302, location);
    } catch (error) {
      console.error(
        JSON.stringify({
          scope: "meta-oauth",
          event: "callback_error",
          name: error?.name,
        }),
      );
      return res.redirect(
        302,
        crmReturnUrl(null, { meta: "error", reason: "unexpected" }),
      );
    }
  });
  return router;
};

export const createMetaOAuthRouter = ({
  getService = loadDefaultService,
  guard = requirePermission,
} = {}) => {
  const router = express.Router();

  router.get("/authorize", ...guard("settings.manage"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const service = await getService();
      const result = await service.authorize({
        platform: String(req.query.platform || "instagram"),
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
      const service = await getService();
      const status = await service.status(
        String(req.query.platform || "instagram"),
      );
      return res.json({ success: true, status });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post("/test", ...guard("settings.manage"), async (req, res) => {
    try {
      const service = await getService();
      const status = await service.test(
        String(req.body?.platform || "instagram"),
      );
      return res.json({ success: true, status });
    } catch (error) {
      return sendError(res, error);
    }
  });

  return router;
};

export const metaOAuthCallbackRoutes = createMetaOAuthCallbackRouter();
export default createMetaOAuthRouter();
