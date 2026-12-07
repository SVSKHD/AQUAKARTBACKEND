import crypto from "node:crypto";

// Turns a Meta webhook body into one record per event, each with a stable
// eventKey so a redelivered event (Meta retries until it gets a 200) is
// stored and processed once.
//
// body.object names the product: "instagram" (Instagram Graph / Instagram
// Login), "page" (Facebook Pages, incl. Messenger), "threads" later. Each
// entry carries either `changes` (comments, mentions, live_comments, ...)
// or `messaging` (messages, reactions, reads, postbacks, ...).

const PLATFORMS = Object.freeze({
  instagram: "instagram",
  page: "facebook",
  threads: "threads",
});

export const platformOf = (object) =>
  PLATFORMS[String(object || "").toLowerCase()] ||
  `unknown:${String(object || "none").slice(0, 40)}`;

const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value ?? null);
};

const hashOf = (...parts) =>
  crypto
    .createHash("sha256")
    .update(parts.map(stable).join("|"))
    .digest("hex")
    .slice(0, 40);

const str = (value) =>
  value === undefined || value === null || value === "" ? null : String(value);

const timeOf = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Meta uses seconds in entry.time / change values and ms in messaging.
  return new Date(n < 1e12 ? n * 1000 : n);
};

// A messaging item (Instagram/Messenger DMs and their side events).
const messagingEvent = (platform, entry, item) => {
  const sender = str(item.sender?.id);
  const at = item.timestamp ?? entry.time;
  let kind = "messaging";
  let externalId = null;
  if (item.message) {
    kind = item.message.is_echo ? "message_echo" : "message";
    externalId = str(item.message.mid);
    if (item.message.is_deleted) kind = "message_deleted";
  } else if (item.reaction) {
    kind = "reaction";
    externalId = str(item.reaction.mid);
  } else if (item.read) {
    kind = "read";
    externalId = str(item.read.mid);
  } else if (item.postback) {
    kind = "postback";
    externalId = str(item.postback.mid);
  } else if (item.referral) {
    kind = "referral";
  } else if (item.message_edit) {
    kind = "message_edit";
    externalId = str(item.message_edit.mid);
  }
  // Messages are unique by mid; side events can repeat on the same mid
  // (a reaction added then removed), so they also key on action and time.
  const key =
    kind === "message" || kind === "message_echo" || kind === "message_deleted"
      ? externalId && `${platform}:${kind}:${externalId}`
      : externalId &&
        `${platform}:${kind}:${externalId}:${str(item.reaction?.action) || ""}:${str(at) || ""}:${sender || ""}`;
  return {
    platform,
    source: "messaging",
    field: kind,
    kind,
    accountId: str(entry.id),
    externalId,
    senderId: sender,
    occurredAt: timeOf(at),
    eventKey: key || `${platform}:${kind}:h:${hashOf(entry.id, item)}`,
    payload: item,
  };
};

// A `changes` item (comments, mentions, live_comments, story_insights, ...).
const changeEvent = (platform, entry, change) => {
  const field = str(change.field) || "unknown";
  const value = change.value || {};
  let kind = field;
  let externalId = null;
  if (field === "comments" || field === "live_comments") {
    kind = "comment";
    externalId = str(value.id);
  } else if (field === "mentions") {
    kind = "mention";
    externalId = str(value.comment_id) || str(value.media_id);
  } else if (field === "messages") {
    // Some subscriptions deliver DMs as a change instead of `messaging`.
    kind = "message";
    externalId = str(value.message?.mid) || str(value.mid);
  }
  return {
    platform,
    source: "changes",
    field,
    kind,
    accountId: str(entry.id),
    externalId,
    senderId: str(value.from?.id) || str(value.sender?.id),
    occurredAt: timeOf(value.timestamp ?? entry.time),
    eventKey: externalId
      ? `${platform}:${field}:${externalId}`
      : `${platform}:${field}:h:${hashOf(entry.id, field, value)}`,
    payload: { field, value },
  };
};

export const normalizeMetaEvents = (body = {}) => {
  const platform = platformOf(body?.object);
  const events = [];
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    if (!entry || typeof entry !== "object") continue;
    for (const change of Array.isArray(entry.changes) ? entry.changes : [])
      if (change && typeof change === "object")
        events.push(changeEvent(platform, entry, change));
    for (const item of Array.isArray(entry.messaging) ? entry.messaging : [])
      if (item && typeof item === "object")
        events.push(messagingEvent(platform, entry, item));
  }
  // The same event twice in one delivery counts once.
  const seen = new Set();
  return events.filter((event) =>
    seen.has(event.eventKey) ? false : seen.add(event.eventKey),
  );
};
