import express from "express";
import { requirePermission } from "../middleware/permissions.js";
import { readMetaWebhookConfig } from "../social/meta/config.js";
import {
  createMetaOAuth,
  crmReturnUrl,
  MetaOAuthError,
} from "../social/meta/oauth.js";
import { SignedRequestError } from "../social/meta/appCallbacks.js";

// Meta OAuth for connecting Instagram and Threads from the CRM
// (?platform=instagram|threads, default instagram).
//
//   GET  /v1/social/meta/callback   public; Meta redirects here
//                                   (META_REDIRECT_URI, THREADS_REDIRECT_URI).
//                                   Mounted before the request logger:
//                                   ?code&state never reach access logs.
//   POST /v1/social/meta/deauthorize            public; Meta signed_request
//   POST /v1/social/meta/data-deletion          public; Meta signed_request,
//                                               answers { url, confirmation_code }
//   GET  /v1/social/meta/data-deletion/status   public; ?code=<confirmation>
//   GET  /v1/social/meta/authorize  settings.manage. JSON { authorizeUrl }
//                                   for the CRM (Accept: application/json or
//                                   ?format=json), otherwise a 302 to Meta.
//   GET  /v1/social/meta/status     settings.read. Connection status.
//   POST /v1/social/meta/test       settings.manage. Checks the stored token.
//   POST /v1/social/meta/renew      settings.manage. Renews the Threads token.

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
  const { threadsServices } = await import("../social/meta/threadsServices.js");
  const { auth: threads } = await threadsServices();
  defaultService = createMetaOAuth({
    getConfig: () => readMetaWebhookConfig(),
    getInstagramConfig: () => loadInstagramConfig(),
    State,
    Connection,
    envStore: aquaEnvStore,
    threads,
  });
  return defaultService;
};

const apiBase = () =>
  String(process.env.API_BASE_URL || "https://api.aquakart.co.in").replace(
    /\/+$/,
    "",
  );

let defaultCallbacks;
const loadDefaultCallbacks = async () => {
  if (defaultCallbacks) return defaultCallbacks;
  const [
    { default: Record },
    { default: Connection },
    { default: WebhookEvent },
    { aquaEnvStore },
    { createMetaAppCallbacks },
  ] = await Promise.all([
    import("../models/social/metaAppCallback.js"),
    import("../models/social/socialConnection.js"),
    import("../models/social/metaWebhookEvent.js"),
    import("../services/aquaEnv.js"),
    import("../social/meta/appCallbacks.js"),
  ]);
  defaultCallbacks = createMetaAppCallbacks({
    getSecrets: () => [
      { platform: "instagram", secret: readMetaWebhookConfig().appSecret },
      {
        platform: "threads",
        secret: readMetaWebhookConfig().threads.appSecret,
      },
    ],
    Record,
    Connection,
    WebhookEvent,
    envStore: aquaEnvStore,
    statusUrl: (code) =>
      `${apiBase()}/v1/social/meta/data-deletion/status?code=${encodeURIComponent(code)}`,
  });
  return defaultCallbacks;
};

const escapeHtml = (text) =>
  String(text ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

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
  getCallbacks = loadDefaultCallbacks,
} = {}) => {
  const router = express.Router();

  // Meta's signed callbacks. A bad signature is a 400 with no details.
  const signed = (handler) => async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const callbacks = await getCallbacks();
      return await handler(req, res, callbacks, req.body?.signed_request);
    } catch (error) {
      if (error instanceof SignedRequestError)
        return res.status(400).json({
          success: false,
          code: error.code,
          message: "Invalid request",
        });
      console.error(
        JSON.stringify({
          scope: "meta-app-callbacks",
          event: "error",
          name: error?.name,
        }),
      );
      return res.status(500).json({
        success: false,
        code: "UNEXPECTED",
        message: "Unexpected error",
      });
    }
  };
  router.post(
    "/deauthorize",
    signed(async (req, res, callbacks, signedRequest) => {
      await callbacks.deauthorize(signedRequest);
      return res.json({ success: true });
    }),
  );
  router.post(
    "/data-deletion",
    signed(async (req, res, callbacks, signedRequest) => {
      const answer = await callbacks.dataDeletion(signedRequest);
      return res.json(answer);
    }),
  );
  router.get("/data-deletion/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const callbacks = await getCallbacks();
      const status = await callbacks.deletionStatus(
        String(req.query.code || ""),
      );
      const wantsJson =
        req.query.format === "json" || req.accepts(["html", "json"]) === "json";
      if (wantsJson)
        return status
          ? res.json({ success: true, status })
          : res.status(404).json({ success: false, code: "NOT_FOUND" });
      const body = status
        ? `<p>Request <strong>${escapeHtml(status.confirmationCode)}</strong> (${escapeHtml(status.platform)}) was received on ${escapeHtml(status.requestedAt)}.</p><p>Status: <strong>${escapeHtml(status.status)}</strong>${status.completedAt ? ` on ${escapeHtml(status.completedAt)}` : ""}.</p>`
        : "<p>No data deletion request with that confirmation code was found.</p>";
      return res
        .status(status ? 200 : 404)
        .type("html")
        .send(
          `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aquakart data deletion status</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.4rem">Aquakart data deletion status</h1>${body}</body></html>`,
        );
    } catch {
      return res.status(500).json({
        success: false,
        code: "UNEXPECTED",
        message: "Unexpected error",
      });
    }
  });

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

  router.post("/renew", ...guard("settings.manage"), async (req, res) => {
    try {
      const service = await getService();
      const result = await service.renew(
        String(req.body?.platform || "threads"),
        { actorId: req.user?._id || null },
      );
      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, error);
    }
  });

  return router;
};

export const metaOAuthCallbackRoutes = createMetaOAuthCallbackRouter();
export default createMetaOAuthRouter();
