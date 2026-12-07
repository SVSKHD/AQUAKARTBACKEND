import { platformEnabled } from "./config.js";

// Stores webhook events once (unique eventKey) and processes them after the
// HTTP response has gone back to Meta.
//
// Handlers are looked up by "<platform>:<kind>" (e.g. "instagram:comment",
// "instagram:message", "facebook:message", "threads:reply" later). None are
// registered yet: events are stored and marked "ignored" with handler null
// until a feature adds one. A handler gets the stored event (plain object)
// and must be idempotent; a throw marks the event "failed".
//
// Logs carry counts, kinds and keys only: never message text, usernames,
// tokens or the payload.

const isDuplicate = (error) =>
  error?.code === 11000 ||
  (Array.isArray(error?.writeErrors) &&
    error.writeErrors.every((w) => (w.code ?? w.err?.code) === 11000));

export const createMetaWebhookProcessor = ({
  Event,
  handlers = {},
  getConfig,
  log = console,
  defer = (fn) => setImmediate(fn),
  clock = () => new Date(),
}) => {
  const logLine = (level, data) =>
    log[level]?.(JSON.stringify({ scope: "meta-webhook", ...data }));

  // Inserts each event; a duplicate key means Meta sent it before.
  const store = async (events) => {
    const fresh = [];
    let duplicates = 0;
    for (const event of events) {
      try {
        const doc = await Event.create({ ...event, status: "received" });
        fresh.push(doc.toObject ? doc.toObject() : doc);
      } catch (error) {
        if (isDuplicate(error)) duplicates += 1;
        else throw error;
      }
    }
    return { fresh, duplicates };
  };

  const processOne = async (event) => {
    const config = getConfig();
    const name = `${event.platform}:${event.kind}`;
    const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
    if (!platformEnabled(config, event.platform) || !handler) {
      await Event.updateOne(
        { _id: event._id, status: "received" },
        {
          $set: {
            status: "ignored",
            handler: null,
            processedAt: clock(),
            lastError: handler ? "platform_disabled" : null,
          },
        },
      );
      return "ignored";
    }
    const claimed = await Event.findOneAndUpdate(
      { _id: event._id, status: { $in: ["received", "failed"] } },
      { $set: { status: "processing", handler: name }, $inc: { attempts: 1 } },
      { returnDocument: "after" },
    ).lean();
    if (!claimed) return "skipped";
    try {
      await handler(claimed);
      await Event.updateOne(
        { _id: event._id },
        {
          $set: { status: "processed", processedAt: clock(), lastError: null },
        },
      );
      return "processed";
    } catch (error) {
      await Event.updateOne(
        { _id: event._id },
        {
          $set: {
            status: "failed",
            lastError: String(error?.code || error?.name || "Error").slice(
              0,
              100,
            ),
          },
        },
      );
      logLine("error", {
        event: "handler_failed",
        key: event.eventKey,
        handler: name,
        attempts: claimed.attempts,
        error: String(error?.code || error?.name || "Error"),
      });
      return "failed";
    }
  };

  const processAll = async (events) => {
    const outcomes = {};
    for (const event of events) {
      let outcome;
      try {
        outcome = await processOne(event);
      } catch (error) {
        outcome = "error";
        logLine("error", {
          event: "process_error",
          key: event.eventKey,
          error: String(error?.code || error?.name || "Error"),
        });
      }
      outcomes[outcome] = (outcomes[outcome] || 0) + 1;
    }
    logLine("log", { event: "processed", count: events.length, outcomes });
    return outcomes;
  };

  return {
    // Stores the events and schedules processing; resolves once they are
    // safely stored, so the route can answer Meta straight away.
    async ingest(events) {
      const { fresh, duplicates } = await store(events);
      logLine("log", {
        event: "received",
        total: events.length,
        stored: fresh.length,
        duplicates,
        kinds: [...new Set(events.map((e) => `${e.platform}:${e.kind}`))],
      });
      if (fresh.length) defer(() => processAll(fresh));
      return { stored: fresh.length, duplicates };
    },
    processAll,
  };
};
