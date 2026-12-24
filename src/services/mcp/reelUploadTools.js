import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import mongoose from "mongoose";
import { BlogToolError } from "./errors.js";
import { REEL_FOLDER } from "../../social/reels/storage.js";

// Finished Reel videos from MCP clients (docs/MCP_REEL_IMPORT.md).
//
//   aquakart_create_reel_upload  -> a short-lived upload URL for one MP4
//   PUT  /v1/mcp/reel-uploads/:t -> the bytes, whole or in ranges
//   HEAD /v1/mcp/reel-uploads/:t -> how many bytes arrived (resume point)
//   (server) check, brand, encode, store         -> status "ready"
//   aquakart_get_reel_upload     -> status, problems, preview
//   aquakart_create_reel_draft   -> the CRM draft (socialTools.js)
//
// The bytes go to a temp folder on this instance (uploadDir) and are
// recorded in MongoDB (AquaMcpReelUpload), so a transfer cut off by the
// network or a restart resumes from the received offset. The upload URL is
// the only credential the shell needs (the OAuth token never reaches it);
// only its SHA-256 is stored, and creating the upload again with the same
// idempotencyKey gives a fresh URL for the same upload, bytes kept.
// Logs never contain the URL or token.

export const UPLOAD_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const SHA256 = /^[a-f0-9]{64}$/;
const WRITE_LEASE_MS = 15 * 60 * 1000;
const PROCESS_LEASE_MS = 20 * 60 * 1000;
export const MAX_PROCESS_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000];
const DAY = 24 * 3600 * 1000;
const ACTIVE = ["pending", "receiving"];
// This process. A write lease left by an earlier process on the same host
// (the server restarted mid-transfer) may be taken over at once.
const BOOT = randomBytes(8).toString("hex");
const DONE = ["received", "processing", "ready"];

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const iso = (value) => (value ? new Date(value).toISOString() : null);
const fail = (code, message, details, extra = {}) =>
  Object.assign(new BlogToolError(code, message, details), extra);

const hashFile = async (file) => {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
};
const sizeOf = async (file) => {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
};

// Counts the bytes of a request body and stops it past `limit`.
const counter = (limit, onBytes) =>
  new Transform({
    transform(chunk, _encoding, callback) {
      if (onBytes(chunk.length) > limit)
        return callback(
          fail(
            "RANGE_TOO_LONG",
            "More bytes arrived than the range or file size declared",
          ),
        );
      return callback(null, chunk);
    },
  });

export const parseContentRange = (header, expectedBytes) => {
  if (!header) return null;
  const match = RANGE.exec(String(header).trim());
  if (!match)
    throw fail(
      "VALIDATION_FAILED",
      "Content-Range must look like 'bytes <start>-<end>/<total>'",
    );
  const [start, end, total] = match.slice(1).map(Number);
  if (total !== expectedBytes)
    throw fail(
      "VALIDATION_FAILED",
      `Content-Range total ${total} differs from the declared size ${expectedBytes}`,
    );
  if (end < start || end >= total)
    throw fail("VALIDATION_FAILED", "Content-Range end is out of range");
  return { start, end, length: end - start + 1 };
};

export const createReelUploadTools = ({
  store,
  config,
  storage,
  processor,
  // Official logo for the overlay: { buffer, url, variant, widthPercent }.
  loadBrandLogo,
  // Stores the cover picture like a poster; returns a media snapshot.
  storePoster,
  audit = async () => {},
  now = () => new Date(),
  log = console,
  host = os.hostname(),
  newObjectId = () => new mongoose.Types.ObjectId(),
  // Starts processing soon after the last byte (in this process).
  schedule = (fn) => setImmediate(fn),
}) => {
  const limits = config.reel;
  const uploadDir =
    limits.uploadDir || path.join(os.tmpdir(), "aquakart-reel-uploads");
  const partPath = (upload) => path.join(uploadDir, `${upload._id}.mp4.part`);
  const logEvent = (fields) => log.log(JSON.stringify(fields));
  const uploadUrl = (token) => `${config.resourceUrl}/reel-uploads/${token}`;
  const purgeAfterExpiry = (expiresAt) =>
    new Date(new Date(expiresAt).getTime() + DAY);

  // The stored video fields (same as a rendered Reel's render.video).
  const videoRecord = (stored, result, summary = result.summary) => ({
    publicId: stored.publicId,
    url: stored.url,
    bytes: stored.bytes || result.buffer.length,
    durationSec: summary.durationSec ?? null,
    width: summary.width ?? null,
    height: summary.height ?? null,
    fps: summary.fps ?? null,
    videoCodec: summary.videoCodec ?? null,
    audioCodec: summary.audioCodec ?? null,
    audioSampleRate: summary.audioSampleRate ?? null,
    audioMaxDb: summary.audioMaxDb ?? null,
    audioMeanDb: summary.audioMeanDb ?? null,
    profile: summary.profile ?? null,
    videoProfile: summary.videoProfile ?? null,
    videoLevel: summary.videoLevel ?? null,
    videoBitRate: summary.videoBitRate ?? null,
    maxKeyframeGapSec: summary.maxKeyframeGapSec ?? null,
    audioProfile: summary.audioProfile ?? null,
    audioChannels: summary.audioChannels ?? null,
    audioBitRate: summary.audioBitRate ?? null,
    hasAudio: Boolean(summary.hasAudio),
    sha256: result.sha256,
    renderedAt: now(),
  });

  const view = (upload) => {
    const expired =
      ACTIVE.includes(upload.status) && new Date(upload.expiresAt) <= now();
    const next = {
      pending: "PUT the MP4 to the upload URL",
      receiving:
        "Resume: HEAD the upload URL for Upload-Offset, then PUT the rest with Content-Range",
      received: "Wait: the server is checking the video",
      processing: "Wait: the server is checking the video",
      ready: upload.postId
        ? "Done: the draft exists (postId)"
        : "Create the draft with aquakart_create_reel_draft",
      failed:
        "Fix the problems, then create a new upload (a new idempotencyKey)",
    }[upload.status];
    return {
      uploadId: String(upload._id),
      status: upload.status,
      expired,
      expiresAt: iso(upload.expiresAt),
      expectedBytes: upload.expectedBytes,
      receivedBytes: upload.receivedBytes || 0,
      fileName: upload.fileName || null,
      sha256: upload.sourceSha256 || null,
      attempts: upload.processing?.attempts || 0,
      validation: upload.validation?.checkedAt
        ? {
            ok: Boolean(upload.validation.ok),
            problems: upload.validation.problems || [],
            source: upload.validation.source || null,
            output: upload.validation.summary || null,
            audio: upload.validation.audio || null,
            checkedAt: iso(upload.validation.checkedAt),
          }
        : null,
      branding: upload.branding?.appliedAt
        ? {
            logoUrl: upload.branding.logoUrl || null,
            variant: upload.branding.variant || null,
            domain: upload.branding.domain || null,
            placement: upload.branding.placement || null,
            appliedAt: iso(upload.branding.appliedAt),
          }
        : null,
      preBranded: Boolean(upload.preBranded),
      // The CRM overlay (official logo + aquakart.co.in): on for this
      // video unless the upload was declared pre-branded. available: both
      // versions exist, so staff can switch it in the CRM.
      overlay:
        upload.status === "ready"
          ? {
              enabled: !upload.preBranded,
              available: Boolean(
                upload.variants?.plain && upload.variants?.branded,
              ),
              keptAsUploaded: Boolean(
                upload.variants?.original?.publicId &&
                upload.variants.original.publicId ===
                  upload.variants?.plain?.publicId,
              ),
              error: upload.overlayError?.code
                ? {
                    variant: upload.overlayError.variant,
                    code: upload.overlayError.code,
                    message: upload.overlayError.message,
                  }
                : null,
            }
          : null,
      preview:
        upload.status === "ready" && upload.video?.url
          ? {
              videoUrl: upload.video.url,
              posterUrl: upload.poster?.imageUrl || null,
              durationSec: upload.video.durationSec ?? null,
              width: upload.video.width ?? null,
              height: upload.video.height ?? null,
              hasAudio: Boolean(upload.video.hasAudio),
              bytes: upload.video.bytes ?? null,
            }
          : null,
      error: upload.error?.code
        ? {
            code: upload.error.code,
            message: upload.error.message,
            problems: upload.error.problems || [],
            retryable: Boolean(upload.error.retryable),
          }
        : null,
      postId: upload.postId ? String(upload.postId) : null,
      next: expired
        ? "The URL expired: call aquakart_create_reel_upload again with the same idempotencyKey for a new URL (received bytes are kept)"
        : next,
    };
  };

  const loadOwned = async (uploadId, ctx) => {
    const upload = await store.findReelUploadById(uploadId);
    if (
      !upload ||
      String(upload.adminUser) !== String(ctx.auth.adminUserId) ||
      upload.clientId !== ctx.auth.clientId
    )
      throw fail("REEL_UPLOAD_NOT_FOUND", "No Reel upload with that id");
    return upload;
  };

  const instructions = (url, upload) =>
    [
      `PUT the MP4 bytes to uploadUrl before ${iso(upload.expiresAt)} (no Authorization header: the URL is the credential; never share or log it).`,
      `Whole file: curl --fail -sS -X PUT -H "Content-Type: video/mp4" --data-binary @reel.mp4 "${url}"`,
      `Resume after an interruption (curl's own -C doesn't resume HTTP uploads): OFFSET=$(curl -sSI "${url}" | tr -d '\\r' | awk -F': ' 'tolower($1)=="upload-offset"{print $2}'); SIZE=${upload.expectedBytes}; tail -c +$((OFFSET+1)) reel.mp4 | curl --fail -sS -X PUT -H "Content-Type: video/mp4" -H "Content-Range: bytes $OFFSET-$((SIZE-1))/$SIZE" -T - "${url}".`,
      "Then poll aquakart_get_reel_upload until status is ready (or failed with the problems), and call aquakart_create_reel_draft.",
    ].join(" ");

  const tools = {
    uploadDir,

    // aquakart_create_reel_upload
    async createReelUpload(args, ctx) {
      const {
        idempotencyKey,
        bytes,
        sha256: declared,
        fileName,
        replacesPostId,
        preBranded = false,
      } = args;
      if (!Number.isInteger(bytes) || bytes < 1)
        throw fail("VALIDATION_FAILED", "bytes must be the file size");
      if (bytes > limits.maxBytes)
        throw fail(
          "VIDEO_TOO_LARGE",
          `The video is ${bytes} bytes; at most ${limits.maxBytes} bytes is accepted`,
          { maxBytes: limits.maxBytes },
        );
      const declaredSha256 = declared ? String(declared).toLowerCase() : null;
      if (declaredSha256 && !SHA256.test(declaredSha256))
        throw fail("VALIDATION_FAILED", "sha256 must be 64 hex characters");
      const owner = {
        adminUser: ctx.auth.adminUserId,
        clientId: ctx.auth.clientId,
        idempotencyKey,
      };
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now().getTime() + limits.urlTtlSeconds * 1000);
      const existing = await store.findReelUploadByKey(owner);
      if (existing) {
        if (
          existing.expectedBytes !== bytes ||
          Boolean(existing.replacesPost) !== Boolean(replacesPostId) ||
          Boolean(existing.preBranded) !== Boolean(preBranded) ||
          (replacesPostId &&
            String(existing.reservedPostId) !== String(replacesPostId)) ||
          (declaredSha256 &&
            existing.declaredSha256 &&
            existing.declaredSha256 !== declaredSha256)
        )
          throw fail(
            "IDEMPOTENCY_CONFLICT",
            "This idempotencyKey was used for a different file; use a new key",
            { uploadId: String(existing._id) },
          );
        // Already in, or refused: nothing to send again.
        if (!ACTIVE.includes(existing.status))
          return {
            upload: { ...view(existing), uploadUrl: null },
            replayed: true,
            instructions: view(existing).next,
          };
        // Still uploading: a fresh URL for the same upload, bytes kept.
        const renewed = await store.updateReelUpload(
          existing._id,
          { status: { $in: ACTIVE } },
          {
            $set: {
              tokenHash: sha256(token),
              expiresAt,
              purgeAt: purgeAfterExpiry(expiresAt),
            },
          },
        );
        if (!renewed) return tools.createReelUpload(args, ctx);
        const url = uploadUrl(token);
        logEvent({
          event: "mcp.reel_upload.renewed",
          uploadId: String(renewed._id),
          clientId: ctx.auth.clientId,
          correlationId: ctx.correlationId,
        });
        return {
          upload: {
            ...view(renewed),
            uploadUrl: url,
            method: "PUT",
            maxBytes: limits.maxBytes,
            acceptedTypes: ["video/mp4"],
          },
          replayed: true,
          instructions: instructions(url, renewed),
        };
      }
      // A new video for an existing imported Reel: the file is named after
      // that post, so the media cleanup keeps it with the post.
      if (replacesPostId) {
        const post = await store.findSocialPost(replacesPostId);
        if (!post)
          throw fail("SOCIAL_POST_NOT_FOUND", "No social post with that id");
        if (post.format !== "reel" || !post.reel?.external?.sourceSha256)
          throw fail(
            "SOCIAL_POST_NOT_EDITABLE",
            "Only a Reel imported through aquakart_create_reel_draft can get a new video file",
          );
        if (["publishing", "published"].includes(post.status))
          throw fail(
            "SOCIAL_POST_NOT_EDITABLE",
            `A ${post.status} post's video can't be replaced`,
            { status: post.status },
          );
      }
      let upload;
      try {
        upload = await store.createReelUpload({
          ...owner,
          tokenHash: sha256(token),
          clientName: ctx.auth.clientName,
          reservedPostId: replacesPostId || newObjectId(),
          ...(replacesPostId ? { replacesPost: true } : {}),
          ...(preBranded ? { preBranded: true } : {}),
          status: "pending",
          expectedBytes: bytes,
          receivedBytes: 0,
          declaredSha256: declaredSha256 || undefined,
          fileName: fileName ? String(fileName).slice(0, 200) : undefined,
          host,
          expiresAt,
          purgeAt: purgeAfterExpiry(expiresAt),
        });
      } catch (error) {
        // Same key created by a concurrent call: answer like a replay.
        if (error?.code === 11000) return tools.createReelUpload(args, ctx);
        throw error;
      }
      await audit({
        action: "mcp.social.reel_upload.create",
        adminUserId: ctx.auth.adminUserId,
        resourceType: "AquaMcpReelUpload",
        resourceId: upload._id,
        metadata: {
          clientId: ctx.auth.clientId,
          bytes,
          correlationId: ctx.correlationId,
        },
      }).catch(() => {});
      logEvent({
        event: "mcp.reel_upload.created",
        uploadId: String(upload._id),
        clientId: ctx.auth.clientId,
        bytes,
        correlationId: ctx.correlationId,
      });
      const url = uploadUrl(token);
      return {
        upload: {
          ...view(upload),
          uploadUrl: url,
          method: "PUT",
          maxBytes: limits.maxBytes,
          acceptedTypes: ["video/mp4"],
        },
        replayed: false,
        instructions: instructions(url, upload),
      };
    },

    // aquakart_get_reel_upload
    async getReelUpload({ uploadId }, ctx) {
      return { upload: view(await loadOwned(uploadId, ctx)) };
    },

    // For aquakart_create_reel_draft (socialTools.js).
    loadOwnedUpload: loadOwned,
    markUsed: (upload, postId) =>
      store.updateReelUpload(
        upload._id,
        { status: "ready" },
        { $set: { postId, usedAt: now(), purgeAt: null } },
      ),

    // HEAD: where to resume.
    async uploadState(token) {
      const upload = await tools.findByToken(token);
      const received = await tools.reconcile(upload);
      return {
        uploadId: String(upload._id),
        status: upload.status,
        expectedBytes: upload.expectedBytes,
        receivedBytes: DONE.includes(upload.status)
          ? upload.expectedBytes
          : received,
        expiresAt: iso(upload.expiresAt),
      };
    },

    async findByToken(token) {
      if (typeof token !== "string" || !UPLOAD_TOKEN.test(token))
        throw fail("UPLOAD_NOT_FOUND", "Unknown or expired upload URL");
      const upload = await store.findReelUploadByTokenHash(sha256(token));
      if (!upload)
        throw fail("UPLOAD_NOT_FOUND", "Unknown or expired upload URL");
      if (ACTIVE.includes(upload.status) && new Date(upload.expiresAt) <= now())
        throw fail(
          "UPLOAD_EXPIRED",
          "This upload URL expired; call aquakart_create_reel_upload again with the same idempotencyKey for a new URL (received bytes are kept)",
          { uploadId: String(upload._id), receivedBytes: upload.receivedBytes },
        );
      return upload;
    },

    // The bytes really on disk are the truth (a crash may have stopped the
    // database update after a write, or the temp folder may be gone).
    async reconcile(upload) {
      if (!ACTIVE.includes(upload.status)) return upload.receivedBytes || 0;
      const onDisk = Math.min(
        await sizeOf(partPath(upload)),
        upload.expectedBytes,
      );
      if (onDisk !== (upload.receivedBytes || 0))
        await store.updateReelUpload(
          upload._id,
          { status: { $in: ACTIVE } },
          {
            $set: {
              receivedBytes: onDisk,
              status: onDisk ? "receiving" : "pending",
            },
          },
        );
      return onDisk;
    },

    // PUT: writes one range (or the whole file) to the temp file.
    // body: readable stream; headers: { contentRange, contentLength }.
    async receive(token, body, { contentRange, contentLength } = {}) {
      const upload = await tools.findByToken(token);
      if (DONE.includes(upload.status))
        return {
          uploadId: String(upload._id),
          status: upload.status,
          receivedBytes: upload.expectedBytes,
          expectedBytes: upload.expectedBytes,
          complete: true,
          alreadyComplete: true,
        };
      if (upload.status === "failed")
        throw fail(
          "REEL_UPLOAD_FAILED",
          "This upload was refused; create a new upload",
          { uploadId: String(upload._id), error: upload.error?.code },
        );
      const range = parseContentRange(contentRange, upload.expectedBytes) || {
        start: 0,
        end: upload.expectedBytes - 1,
        length: upload.expectedBytes,
      };
      const declaredLength =
        contentLength === undefined || contentLength === null
          ? null
          : Number(contentLength);
      if (declaredLength !== null && declaredLength !== range.length)
        throw fail(
          "VALIDATION_FAILED",
          `Content-Length ${declaredLength} differs from the ${range.length} bytes the range needs`,
        );
      await mkdir(uploadDir, { recursive: true });
      const file = partPath(upload);
      const received = await tools.reconcile(upload);
      if (range.start !== 0 && range.start !== received)
        throw fail(
          "OFFSET_MISMATCH",
          `The server has ${received} bytes; send the range starting at ${received}`,
          { receivedBytes: received },
        );
      const writer = await store.updateReelUpload(
        upload._id,
        {
          status: { $in: ACTIVE },
          $or: [
            { writingUntil: null },
            { writingUntil: { $lte: now() } },
            { host, writer: { $ne: BOOT } },
          ],
        },
        {
          $set: {
            writingUntil: new Date(now().getTime() + WRITE_LEASE_MS),
            writer: BOOT,
            host,
          },
        },
      );
      if (!writer)
        throw fail(
          "UPLOAD_IN_PROGRESS",
          "Another request is writing to this upload; wait for it, then HEAD for the offset",
          undefined,
          { retryable: true },
        );
      let count = 0;
      let streamError = null;
      try {
        const handle = await open(file, range.start === 0 ? "w" : "r+");
        // The stream closes the file when done (flush: fsync first), also
        // when the client goes away.
        await pipeline(
          body,
          counter(range.length, (n) => (count += n)),
          handle.createWriteStream({ start: range.start, flush: true }),
        );
      } catch (error) {
        streamError = error;
      }
      const size = Math.min(await sizeOf(file), upload.expectedBytes);
      const set = {
        receivedBytes: size,
        status: size ? "receiving" : "pending",
        writingUntil: null,
      };
      if (size === upload.expectedBytes && !streamError) {
        const digest = await hashFile(file);
        if (upload.declaredSha256 && digest !== upload.declaredSha256) {
          await rm(file, { force: true });
          await store.updateReelUpload(
            upload._id,
            {},
            {
              $set: {
                receivedBytes: 0,
                status: "pending",
                writingUntil: null,
              },
            },
          );
          logEvent({
            event: "mcp.reel_upload.checksum_mismatch",
            uploadId: String(upload._id),
          });
          throw fail(
            "CHECKSUM_MISMATCH",
            "The received file's SHA-256 differs from the declared one; the bytes were discarded, send the whole file again",
          );
        }
        Object.assign(set, {
          status: "received",
          sourceSha256: digest,
          receivedAt: now(),
          "processing.nextAttemptAt": now(),
        });
      }
      const saved = await store.updateReelUpload(upload._id, {}, { $set: set });
      logEvent({
        event: streamError
          ? "mcp.reel_upload.interrupted"
          : "mcp.reel_upload.range",
        uploadId: String(upload._id),
        start: range.start,
        bytes: count,
        receivedBytes: size,
        expectedBytes: upload.expectedBytes,
        complete: set.status === "received",
      });
      if (streamError) {
        if (streamError instanceof BlogToolError) throw streamError;
        throw fail(
          "UPLOAD_INTERRUPTED",
          "The transfer stopped before the range was complete; HEAD the URL for the offset and resume",
          { receivedBytes: size },
          { retryable: true },
        );
      }
      if (set.status === "received")
        schedule(() =>
          tools
            .processNext()
            .catch((error) =>
              log.error?.("Reel import failed:", error?.message || error),
            ),
        );
      return {
        uploadId: String(saved?._id || upload._id),
        status: set.status,
        receivedBytes: size,
        expectedBytes: upload.expectedBytes,
        complete: set.status === "received",
        alreadyComplete: false,
      };
    },

    // Processes the next received upload on this host. Returns
    // { processed, failed, retry } or {} when there is nothing to do.
    async processNext() {
      const at = now();
      await store.failExhaustedReelUploads?.({
        host,
        now: at,
        maxAttempts: MAX_PROCESS_ATTEMPTS,
        error: {
          code: "PROCESSING_INTERRUPTED",
          message:
            "Processing was interrupted too many times; create a new upload",
          retryable: false,
          at,
        },
      });
      const upload = await store.claimReelUploadProcessing({
        host,
        now: at,
        lockMs: PROCESS_LEASE_MS,
        maxAttempts: MAX_PROCESS_ATTEMPTS,
      });
      if (!upload) return {};
      return tools.process(upload);
    },

    async process(upload) {
      const started = Date.now();
      const file = partPath(upload);
      const mine = { status: "processing" };
      const finish = (set) =>
        store.updateReelUpload(upload._id, mine, {
          $set: {
            ...set,
            "processing.lockedUntil": null,
            "processing.finishedAt": now(),
          },
        });
      const refuse = async (code, message, problems, extra = {}) => {
        await finish({
          status: "failed",
          error: { code, message, problems, retryable: false, at: now() },
          purgeAt: new Date(now().getTime() + DAY),
          ...extra,
        });
        await rm(file, { force: true }).catch(() => {});
        logEvent({
          event: "mcp.reel_upload.refused",
          uploadId: String(upload._id),
          code,
          problems,
          durationMs: Date.now() - started,
        });
        return { failed: true, code };
      };
      if (!(await sizeOf(file))) {
        // The temp file is gone (e.g. a container replaced without the
        // upload volume): the client sends it again, same upload.
        await finish({
          status: "pending",
          receivedBytes: 0,
          expiresAt: new Date(now().getTime() + limits.urlTtlSeconds * 1000),
          error: {
            code: "UPLOAD_FILE_MISSING",
            message:
              "The received file is no longer on the server; call aquakart_create_reel_upload again with the same idempotencyKey and send it again",
            retryable: true,
            at: now(),
          },
        });
        return { failed: true, code: "UPLOAD_FILE_MISSING" };
      }
      try {
        const inspected = await processor.inspectSource(file, {
          maxBytes: limits.maxBytes,
          maxSeconds: limits.maxSeconds,
        });
        if (inspected.problems.length)
          return refuse(
            "VIDEO_INVALID",
            `The video can't be used: ${inspected.problems.join("; ")}`,
            inspected.problems,
            {
              validation: {
                ok: false,
                problems: inspected.problems,
                source: inspected.summary,
                checkedAt: now(),
              },
            },
          );
        // Versions (docs/MCP_REEL_IMPORT.md "Branding overlay"):
        //   plain   - publishable without the CRM overlay: the file itself
        //             when it already passes the Reels checks, else a clean
        //             encode (no logo added)
        //   branded - with the official logo + aquakart.co.in
        //   original - the file exactly as uploaded
        // A pre-branded upload needs plain (the overlay starts off); any
        // other needs branded. The other version is made when possible so
        // the CRM toggle can switch; its failure only disables the toggle.
        const preBranded = Boolean(upload.preBranded);
        const common = {
          plan: inspected.plan,
          comment: `aquakart-reel-import:${upload._id}`,
          maxBytes: limits.maxBytes,
        };
        const source = await readFile(file);
        const sourceSha256 = sha256(source);
        const makePlain = async () => {
          const asIs = await processor.asIs(file, common);
          if (asIs.ok) return { ...asIs, asIs: true };
          return {
            ...(await processor.brand(file, { ...common, logo: null })),
            asIs: false,
          };
        };
        let logo = null;
        const makeBranded = async () => {
          logo = logo || (await loadBrandLogo());
          return processor.brand(file, {
            ...common,
            logo: logo.buffer,
            widthPercent: logo.widthPercent,
          });
        };
        let overlayError = null;
        const optional = async (variant, make) => {
          try {
            return await make();
          } catch (error) {
            overlayError = {
              variant,
              code: error?.code || "PROCESSING_FAILED",
              message: String(error?.message || error).slice(0, 300),
              at: now(),
            };
            return null;
          }
        };
        const plainResult = preBranded
          ? await makePlain()
          : await optional("plain", makePlain);
        const brandedResult = preBranded
          ? await optional("branded", makeBranded)
          : await makeBranded();
        const active = preBranded ? plainResult : brandedResult;
        const storeVariant = async (result, summary = result.summary) => {
          const publicId = `${REEL_FOLDER}/reel_${upload.reservedPostId}_${result.sha256.slice(0, 16)}`;
          const stored = await storage.uploadVideo(result.buffer, {
            publicId,
          });
          return videoRecord(stored, result, summary);
        };
        const variants = {};
        if (plainResult) variants.plain = await storeVariant(plainResult);
        if (brandedResult) variants.branded = await storeVariant(brandedResult);
        // The file as uploaded: the plain version itself when it was kept
        // unchanged, else stored on its own.
        variants.original = plainResult?.asIs
          ? { ...variants.plain, asUploaded: true }
          : {
              ...(await storeVariant(
                { buffer: source, sha256: sourceSha256 },
                inspected.summary,
              )),
              asUploaded: true,
              publishable: false,
            };
        const video = preBranded ? variants.plain : variants.branded;
        const poster = await storePoster({
          buffer: active.poster,
          sha256: active.posterSha256,
          upload,
        });
        const summary = active.summary;
        const done = await finish({
          status: "ready",
          error: null,
          readyAt: now(),
          purgeAt: new Date(now().getTime() + limits.retentionDays * DAY),
          validation: {
            ok: true,
            problems: [],
            source: inspected.summary,
            summary,
            audio: active.audio,
            checkedAt: now(),
          },
          branding:
            brandedResult && logo
              ? {
                  logoUrl: logo.url,
                  logoSha256: sha256(logo.buffer),
                  variant: logo.variant,
                  domain: "aquakart.co.in",
                  placement: brandedResult.placement,
                  appliedAt: now(),
                }
              : null,
          variants,
          overlayError,
          video,
          poster,
        });
        await rm(file, { force: true }).catch(() => {});
        logEvent({
          event: "mcp.reel_upload.ready",
          uploadId: String(upload._id),
          bytes: active.buffer.length,
          durationSec: summary.durationSec,
          audio: active.audio,
          preBranded,
          keptAsUploaded: Boolean(plainResult?.asIs),
          variants: Object.keys(variants),
          overlayError: overlayError?.code || null,
          durationMs: Date.now() - started,
        });
        return { processed: true, upload: done };
      } catch (error) {
        const code = error?.code || "PROCESSING_FAILED";
        if (code === "RENDER_INVALID")
          return refuse(
            code,
            error.message,
            error.details?.problems || [String(error.message)],
          );
        // Storage, the logo download or FFmpeg itself (crash, timeout):
        // try again later, a bounded number of times.
        const attempts = upload.processing?.attempts || 1;
        const retry = attempts < MAX_PROCESS_ATTEMPTS;
        const message = String(error?.message || error).slice(0, 300);
        await finish({
          status: retry ? "received" : "failed",
          "processing.nextAttemptAt": retry
            ? new Date(
                now().getTime() +
                  RETRY_DELAYS_MS[
                    Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)
                  ],
              )
            : null,
          error: { code, message, retryable: retry, at: now() },
          ...(retry ? {} : { purgeAt: new Date(now().getTime() + DAY) }),
        });
        if (!retry) await rm(file, { force: true }).catch(() => {});
        logEvent({
          event: "mcp.reel_upload.processing_failed",
          uploadId: String(upload._id),
          code,
          attempt: attempts,
          retry,
          durationMs: Date.now() - started,
        });
        return { failed: !retry, retry, code };
      }
    },

    // Removes temp files nobody will finish: older than the URL lifetime
    // plus a day, and not part of an upload still in progress.
    async sweepTempFiles() {
      let names = [];
      try {
        names = await readdir(uploadDir);
      } catch {
        return { removed: 0 };
      }
      const cutoff = now().getTime() - limits.urlTtlSeconds * 1000 - DAY;
      let removed = 0;
      for (const name of names) {
        if (!name.endsWith(".mp4.part")) continue;
        const file = path.join(uploadDir, name);
        const info = await stat(file).catch(() => null);
        if (!info || info.mtimeMs > cutoff) continue;
        const upload = await store.findReelUploadById(name.split(".")[0]);
        if (
          upload &&
          ACTIVE.includes(upload.status) &&
          new Date(upload.expiresAt) > now()
        )
          continue;
        await rm(file, { force: true }).catch(() => {});
        removed += 1;
      }
      return { removed };
    },
  };
  return tools;
};
