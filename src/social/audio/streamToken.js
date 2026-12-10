import { createHmac, timingSafeEqual } from "node:crypto";

// Short-lived signed playback links for files the browser can't fetch with
// an Authorization header (an <audio> element can't send one). The link
// carries the file id, an expiry and an HMAC; nothing else. The signing key
// is derived from a server secret that already exists (no new setting), with
// a fixed label so it can't be confused with any other use of that secret.

const LABEL = "aquakart-media-stream-v1";
export const STREAM_TTL_SECONDS = 2 * 60 * 60;

const keyOf = (secret) => {
  if (!secret || String(secret).length < 16)
    throw new Error("Media stream links need a server secret");
  return createHmac("sha256", String(secret)).update(LABEL).digest();
};

const mac = (key, id, exp) =>
  createHmac("sha256", key).update(`${id}.${exp}`).digest("base64url");

export const createStreamSigner = ({
  secret,
  clock = () => new Date(),
  ttlSeconds = STREAM_TTL_SECONDS,
} = {}) => {
  const key = () => keyOf(typeof secret === "function" ? secret() : secret);
  return {
    sign(id) {
      const exp = Math.floor(clock().getTime() / 1000) + ttlSeconds;
      return { exp, sig: mac(key(), String(id), exp) };
    },
    verify(id, exp, sig) {
      const expiry = Number(exp);
      if (!Number.isInteger(expiry) || !sig) return false;
      if (expiry < Math.floor(clock().getTime() / 1000)) return false;
      if (expiry > Math.floor(clock().getTime() / 1000) + ttlSeconds + 60)
        return false;
      const expected = Buffer.from(mac(key(), String(id), expiry));
      const given = Buffer.from(String(sig));
      return (
        expected.length === given.length && timingSafeEqual(expected, given)
      );
    },
  };
};

// "bytes=START-END" → { start, end } within `size`, or null when the header
// is missing, or "invalid" when it can't be satisfied (→ 416).
export const parseRange = (header, size) => {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  let start;
  let end;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!suffix) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
};
