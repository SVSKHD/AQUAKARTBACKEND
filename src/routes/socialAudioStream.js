import express from "express";

// Audio Library playback: GET /v1/social/audio/:audioId/stream?exp&sig
// Public, but only with a short-lived signed link made by the Audio Library
// list (an <audio> element can't send the CRM's Authorization header).
// Supports HTTP Range (seek) and HEAD. Mounted before the request logger so
// the signature in the query string isn't logged. The file's location on
// disk is never exposed.

const lazyServices = async () =>
  (await import("../social/index.js")).socialServices();

export const createAudioStreamRouter = ({
  getServices = lazyServices,
} = {}) => {
  const router = express.Router();
  const handle = async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges, ETag",
    );
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const { audioLibrary } = await getServices();
      const result = await audioLibrary.openStream({
        audioId: String(req.params.audioId || ""),
        exp: req.query.exp,
        sig: req.query.sig ? String(req.query.sig) : "",
        range: req.headers.range,
      });
      res.setHeader("Accept-Ranges", "bytes");
      if (result.status === 416) {
        res.setHeader("Content-Range", `bytes */${result.size}`);
        return res.status(416).end();
      }
      res.setHeader("Content-Type", result.contentType);
      res.setHeader("Content-Length", String(result.end - result.start + 1));
      res.setHeader("Cache-Control", "private, max-age=3600");
      if (result.etag) res.setHeader("ETag", result.etag);
      if (result.status === 206)
        res.setHeader(
          "Content-Range",
          `bytes ${result.start}-${result.end}/${result.size}`,
        );
      res.status(result.status);
      if (req.method === "HEAD") {
        result.stream.destroy?.();
        return res.end();
      }
      result.stream.on("error", () => res.destroy());
      req.on("close", () => result.stream.destroy?.());
      return result.stream.pipe(res);
    } catch (error) {
      const code = error?.code || "STREAM_FAILED";
      const status =
        code === "STREAM_LINK_INVALID"
          ? 403
          : code === "AUDIO_NOT_FOUND" || code === "AUDIO_UNAVAILABLE"
            ? 404
            : 500;
      return res.status(status).json({
        success: false,
        error: { code, message: error?.message || "Playback failed" },
      });
    }
  };
  // Aureon Music preview (96 kb/s MP3) proxied with the backend's key:
  // GET /v1/social/audio/aureon/:trackId/preview?exp&sig (signed link from
  // GET /v1/crm/social-posts/audio/aureon/tracks). Range passes through.
  const aureonPreview = async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges",
    );
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const trackId = String(req.params.trackId || "");
    try {
      const { streamSigner, aureonMusic } = await getServices();
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(trackId) ||
        !streamSigner.verify(
          `aureon:${trackId}`,
          req.query.exp,
          req.query.sig ? String(req.query.sig) : "",
        )
      )
        return res.status(403).json({
          success: false,
          error: {
            code: "STREAM_LINK_INVALID",
            message: "This preview link is invalid or expired; reload",
          },
        });
      const upstream = await aureonMusic.preview(trackId, {
        range: req.headers.range,
      });
      for (const header of [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
      ]) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.status(upstream.status);
      if (req.method === "HEAD" || !upstream.body) {
        await upstream.body?.cancel?.().catch(() => {});
        return res.end();
      }
      const { Readable } = await import("node:stream");
      const stream = Readable.fromWeb(upstream.body);
      stream.on("error", () => res.destroy());
      req.on("close", () => stream.destroy());
      return stream.pipe(res);
    } catch (error) {
      const code = error?.code || "STREAM_FAILED";
      const status =
        code === "NOT_FOUND"
          ? 404
          : code === "NOT_CONFIGURED"
            ? 503
            : error?.status === 416
              ? 416
              : 502;
      return res.status(status).json({
        success: false,
        error: {
          code: code === "NOT_FOUND" ? "PREVIEW_NOT_FOUND" : `AUREON_${code}`,
          message: error?.message || "Preview failed",
        },
      });
    }
  };
  router.get("/aureon/:trackId/preview", aureonPreview);
  router.head("/aureon/:trackId/preview", aureonPreview);
  router.options("/aureon/:trackId/preview", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Range");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.status(204).end();
  });
  router.get("/:audioId/stream", handle);
  router.head("/:audioId/stream", handle);
  router.options("/:audioId/stream", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Range");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.status(204).end();
  });
  return router;
};

export default createAudioStreamRouter();
