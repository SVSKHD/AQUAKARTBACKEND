import crypto from "node:crypto";

// Meta signs every webhook POST with X-Hub-Signature-256:
//   "sha256=" + hex(HMAC-SHA256(app secret, raw request body))
// The raw bytes must be used (re-serialised JSON would not match).

const HEX64 = /^[a-f0-9]{64}$/;

export const signBody = (rawBody, appSecret) =>
  `sha256=${crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;

// "missing_secret" | "missing_body" | "missing_signature" | "malformed" |
// "mismatch" | null (valid).
export const checkSignature = ({ rawBody, header, appSecret }) => {
  if (!appSecret) return "missing_secret";
  if (!rawBody || !Buffer.isBuffer(rawBody)) return "missing_body";
  const value = String(header || "").trim();
  if (!value) return "missing_signature";
  const [scheme, digest] = value.split("=", 2);
  if (scheme !== "sha256" || !HEX64.test(String(digest || "").toLowerCase()))
    return "malformed";
  const expected = crypto
    .createHmac("sha256", appSecret)
    .update(rawBody)
    .digest();
  const received = Buffer.from(digest.toLowerCase(), "hex");
  return received.length === expected.length &&
    crypto.timingSafeEqual(received, expected)
    ? null
    : "mismatch";
};
