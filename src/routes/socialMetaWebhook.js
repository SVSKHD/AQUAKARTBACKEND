import crypto from "node:crypto";
import express from "express";
import { readMetaWebhookConfig } from "../social/meta/config.js";
import { checkSignature } from "../social/meta/signature.js";
import { normalizeMetaEvents } from "../social/meta/events.js";
import { createMetaWebhookProcessor } from "../social/meta/processor.js";

// Meta webhook for Instagram (later Facebook and Threads):
// https://api.aquakart.co.in/v1/social/meta/webhook
//
// Mounted in app.js before the request logger and any staff auth: Meta
// calls it unauthenticated, and the verify token arrives in the query
// string, so it must not reach access logs. app.js keeps req.rawBody for
// this path; the signature is checked on those exact bytes.

const safeEqual = (a, b) => {
  const left = crypto.createHash("sha256").update(String(a)).digest();
  const right = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
};

const line = (log, level, data) =>
  log[level]?.(JSON.stringify({ scope: "meta-webhook", ...data }));

export const createMetaWebhookRouter = ({
  getConfig = () => readMetaWebhookConfig(),
  processor,
  log = console,
} = {}) => {
  const router = express.Router();
  let defaultProcessor;
  const getProcessor = async () => {
    if (processor) return processor;
    if (!defaultProcessor) {
      const { default: Event } =
        await import("../models/social/metaWebhookEvent.js");
      defaultProcessor = createMetaWebhookProcessor({ Event, getConfig, log });
    }
    return defaultProcessor;
  };

  // Subscription check: echo hub.challenge when the token matches.
  router.get("/", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    const { verifyToken } = getConfig();
    const ok =
      Boolean(verifyToken) &&
      mode === "subscribe" &&
      typeof token === "string" &&
      typeof challenge === "string" &&
      safeEqual(token, verifyToken);
    line(log, ok ? "log" : "warn", {
      event: ok ? "verified" : "verify_rejected",
      ...(ok
        ? {}
        : {
            reason: !verifyToken
              ? "token_not_configured"
              : mode !== "subscribe"
                ? "bad_mode"
                : typeof challenge !== "string"
                  ? "missing_challenge"
                  : "token_mismatch",
          }),
    });
    if (!ok) return res.sendStatus(403);
    return res.status(200).type("text/plain").send(challenge);
  });

  // Event delivery: signature first, store, answer, then process.
  router.post("/", async (req, res) => {
    const { appSecret } = getConfig();
    const problem = checkSignature({
      rawBody: req.rawBody,
      header: req.get("x-hub-signature-256"),
      appSecret,
    });
    if (problem === "missing_secret") {
      line(log, "error", {
        event: "rejected",
        reason: "secret_not_configured",
      });
      return res.sendStatus(503);
    }
    if (problem) {
      line(log, "warn", { event: "rejected", reason: `signature_${problem}` });
      return res.sendStatus(401);
    }

    const events = normalizeMetaEvents(req.body);
    if (!events.length) {
      line(log, "log", {
        event: "empty",
        object: String(req.body?.object || "").slice(0, 40),
      });
      return res.status(200).send("EVENT_RECEIVED");
    }
    try {
      await (await getProcessor()).ingest(events);
      return res.status(200).send("EVENT_RECEIVED");
    } catch (error) {
      // Not stored: a 500 makes Meta deliver it again later.
      line(log, "error", {
        event: "store_failed",
        count: events.length,
        error: String(error?.code || error?.name || "Error"),
      });
      return res.sendStatus(500);
    }
  });

  return router;
};

export default createMetaWebhookRouter();
