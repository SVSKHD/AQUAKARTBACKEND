import crypto from "node:crypto";

// Meta's app-level callbacks (App Dashboard → settings):
//
//   Deauthorize callback URL    POST /v1/social/meta/deauthorize
//   Data deletion request URL   POST /v1/social/meta/data-deletion
//   Deletion status (for users) GET  /v1/social/meta/data-deletion/status?code=
//
// Meta sends `signed_request` (form field): "<sig>.<payload>", both base64url,
// sig = HMAC-SHA256(payload text, app secret), payload JSON
// { algorithm: "HMAC-SHA256", issued_at, user_id }. Requests that don't
// verify with the Instagram app's secret (META_APP_SECRET) or the Threads
// app's secret (THREADS_APP_SECRET) are refused; the secret that verifies
// tells which app (platform) sent it.
//
// The data deletion callback must answer
//   { "url": "<status page>", "confirmation_code": "<code>" }
// Each request is recorded (meta_app_callbacks) with a hash of the user id,
// never the id itself.
//
// What Aquakart holds per Meta user and removes:
//   threads   - the connection row (account id, username, scopes, token
//               fingerprint) and, when the user is the connected Threads
//               account, THREADS_ACCESS_TOKEN in aqua-env (data deletion).
//               Deauthorize marks the connection deauthorized: Threads
//               publishing stops until someone reconnects.
//   instagram - webhook events sent by that user (senderId). The Facebook
//               Login user id is app-scoped and not stored, so the Instagram
//               connection only gets a note asking staff to Test it.
// Published posts are Aquakart's own business content and are not user data.

export const MAX_SIGNED_REQUEST_AGE_S = 24 * 60 * 60;

export class SignedRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SignedRequestError";
    this.code = code;
    this.status = 400;
  }
}

const b64urlDecode = (text) =>
  Buffer.from(String(text).replace(/-/g, "+").replace(/_/g, "/"), "base64");

// Verifies a signed_request against the given secrets
// ([{ platform, secret }]); returns { platform, payload }.
export const verifySignedRequest = (signedRequest, secrets, { nowS } = {}) => {
  if (typeof signedRequest !== "string" || signedRequest.length > 4096)
    throw new SignedRequestError("INVALID_SIGNED_REQUEST", "Malformed request");
  const parts = signedRequest.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1])
    throw new SignedRequestError("INVALID_SIGNED_REQUEST", "Malformed request");
  const [sigPart, payloadPart] = parts;
  const signature = b64urlDecode(sigPart);
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(payloadPart).toString("utf8"));
  } catch {
    throw new SignedRequestError("INVALID_SIGNED_REQUEST", "Malformed payload");
  }
  if (String(payload?.algorithm || "").toUpperCase() !== "HMAC-SHA256")
    throw new SignedRequestError("INVALID_SIGNED_REQUEST", "Unknown algorithm");
  const match = secrets
    .filter((s) => s.secret)
    .find(({ secret }) => {
      const expected = crypto
        .createHmac("sha256", secret)
        .update(payloadPart)
        .digest();
      return (
        expected.length === signature.length &&
        crypto.timingSafeEqual(expected, signature)
      );
    });
  if (!match)
    throw new SignedRequestError("INVALID_SIGNATURE", "Signature mismatch");
  const issued = Number(payload.issued_at);
  const now = nowS ?? Math.floor(Date.now() / 1000);
  if (
    Number.isFinite(issued) &&
    issued > 0 &&
    now - issued > MAX_SIGNED_REQUEST_AGE_S
  )
    throw new SignedRequestError("STALE_SIGNED_REQUEST", "Request too old");
  const userId = String(payload.user_id ?? "").trim();
  if (!/^\d{1,40}$/.test(userId))
    throw new SignedRequestError("INVALID_SIGNED_REQUEST", "No user id");
  return { platform: match.platform, payload: { ...payload, user_id: userId } };
};

const hashId = (id) =>
  crypto.createHash("sha256").update(`meta-user:${id}`).digest("hex");

export const createMetaAppCallbacks = ({
  getSecrets,
  Record: CallbackRecord,
  Connection,
  WebhookEvent = null,
  envStore,
  statusUrl,
  now = () => new Date(),
  log = console,
}) => {
  const line = (level, data) =>
    log[level]?.(JSON.stringify({ scope: "meta-app-callbacks", ...data }));

  const verify = (signedRequest) =>
    verifySignedRequest(signedRequest, getSecrets(), {
      nowS: Math.floor(now().getTime() / 1000),
    });

  const newCode = () =>
    `AQ${crypto.randomBytes(9).toString("base64url").toUpperCase()}`;

  const deauthorize = async (signedRequest) => {
    const { platform, payload } = verify(signedRequest);
    const at = now();
    const actions = [];
    if (platform === "threads") {
      const result = await Connection.updateOne(
        { platform: "threads", accountId: payload.user_id },
        {
          $set: {
            deauthorizedAt: at,
            lastCheckOk: false,
            lastCheckedAt: at,
            lastError:
              "deauthorized: the Threads account removed the Aquakart app. Reconnect Threads to publish again.",
          },
        },
      );
      if (result?.matchedCount || result?.modifiedCount)
        actions.push("threads_connection_deauthorized");
    } else {
      await Connection.updateOne(
        { platform: "instagram" },
        {
          $set: {
            lastAttemptAt: at,
            lastAttemptError:
              "deauthorize: a Facebook user removed the Meta app. Run Test connection to confirm Instagram still works.",
          },
        },
      );
      actions.push("instagram_connection_noted");
    }
    await CallbackRecord.create({
      kind: "deauthorize",
      platform,
      userIdHash: hashId(payload.user_id),
      receivedAt: at,
      status: "completed",
      completedAt: now(),
      actions,
    });
    line("info", { event: "deauthorize", platform, actions });
    return { platform, actions };
  };

  const dataDeletion = async (signedRequest) => {
    const { platform, payload } = verify(signedRequest);
    const at = now();
    const confirmationCode = newCode();
    const record = await CallbackRecord.create({
      kind: "data_deletion",
      platform,
      userIdHash: hashId(payload.user_id),
      confirmationCode,
      receivedAt: at,
      status: "received",
      actions: [],
    });
    const actions = [];
    let error = null;
    try {
      if (WebhookEvent) {
        const removed = await WebhookEvent.deleteMany({
          senderId: payload.user_id,
        });
        if (removed?.deletedCount)
          actions.push(`webhook_events_deleted:${removed.deletedCount}`);
      }
      if (platform === "threads") {
        const connection = await Connection.findOne({ platform: "threads" });
        if (connection?.accountId === payload.user_id) {
          try {
            await envStore.remove("THREADS_ACCESS_TOKEN");
            actions.push("threads_token_removed");
          } catch (caught) {
            if (caught?.code !== "NOT_FOUND") throw caught;
          }
          await Connection.updateOne(
            { platform: "threads" },
            {
              $set: {
                accountId: null,
                username: null,
                scopes: [],
                tokenFingerprint: null,
                expiresAt: null,
                issuedAt: null,
                dataAccessExpiresAt: null,
                lastCheckOk: false,
                lastError:
                  "data deleted at the account owner's request. Reconnect Threads to publish again.",
                deauthorizedAt: at,
              },
            },
          );
          actions.push("threads_connection_cleared");
        }
      }
    } catch (caught) {
      error = String(caught?.message || caught).slice(0, 200);
    }
    await CallbackRecord.updateOne(
      { _id: record._id },
      {
        $set: {
          status: error ? "failed" : "completed",
          completedAt: error ? null : now(),
          actions,
          error,
        },
      },
    );
    line(error ? "warn" : "info", {
      event: "data_deletion",
      platform,
      actions,
      failed: Boolean(error),
    });
    return {
      url: statusUrl(confirmationCode),
      confirmation_code: confirmationCode,
    };
  };

  const deletionStatus = async (code) => {
    if (typeof code !== "string" || !/^AQ[A-Z0-9_-]{6,30}$/.test(code))
      return null;
    const doc = await CallbackRecord.findOne({
      kind: "data_deletion",
      confirmationCode: code,
    });
    if (!doc) return null;
    return {
      confirmationCode: doc.confirmationCode,
      platform: doc.platform,
      status: doc.status,
      requestedAt: doc.receivedAt
        ? new Date(doc.receivedAt).toISOString()
        : null,
      completedAt: doc.completedAt
        ? new Date(doc.completedAt).toISOString()
        : null,
    };
  };

  return { deauthorize, dataDeletion, deletionStatus, verify };
};
