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
