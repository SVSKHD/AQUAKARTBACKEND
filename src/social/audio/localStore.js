import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

// A generic file store on a persistent disk (for Aquakart: the Aureon
// server's data disk, bind-mounted into the backend container). Nothing in
// here knows about Aquakart, Instagram or Cloudinary, so it can back any
// "library" of files (audio today).
//
// Safety rules:
// - The root folder is never created here. It must already exist, which on
//   the server means the host folder is mounted. A folder that only exists
//   inside the container would be wiped on the next deploy.
// - With `requireMount`, the root must also be on a different device from
//   its parent folder (a real mount, not a plain folder in the image).
// - File references are plain names matching `refPattern` (no slashes, no
//   ".."), so a reference can never point outside the root.
// - Writes go to a temp file, are read back and checked against the
//   SHA-256, then renamed into place (atomic on one filesystem).
// - The root path is never returned to callers that face a browser.

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

export class LocalStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const createLocalFileStore = ({
  name = "local",
  root,
  refPattern,
  requireMount = false,
  fs = fsp,
  openStream = createReadStream,
} = {}) => {
  if (!root || !path.isAbsolute(root))
    throw new Error("createLocalFileStore needs an absolute root");
  if (!(refPattern instanceof RegExp))
    throw new Error("createLocalFileStore needs a refPattern");

  const fileOf = (ref) => {
    const value = String(ref || "");
    if (!refPattern.test(value) || value.includes("/") || value.includes(".."))
      throw new LocalStoreError("BAD_REF", "Not a valid file reference");
    return path.join(root, value);
  };

  const health = async () => {
    const result = { provider: name, ok: false, writable: false };
    try {
      const info = await fs.stat(root);
      if (!info.isDirectory())
        return { ...result, reason: "The storage path is not a folder" };
      if (requireMount) {
        const parent = await fs.stat(path.dirname(root));
        if (parent.dev === info.dev)
          return {
            ...result,
            reason:
              "The storage folder is not mounted from the server's disk (files would be lost on redeploy)",
          };
      }
      const probe = path.join(
        root,
        `.health-${randomBytes(6).toString("hex")}`,
      );
      await fs.writeFile(probe, "ok");
      await fs.rm(probe, { force: true });
      result.writable = true;
      if (typeof fs.statfs === "function") {
        const stats = await fs.statfs(root).catch(() => null);
        if (stats)
          result.freeBytes = Number(stats.bavail) * Number(stats.bsize);
      }
      return { ...result, ok: true };
    } catch (error) {
      return {
        ...result,
        reason:
          error?.code === "ENOENT"
            ? "The storage folder is not mounted"
            : error?.code === "EACCES" || error?.code === "EROFS"
              ? "The storage folder is not writable"
              : `Storage check failed (${error?.code || "error"})`,
      };
    }
  };

  return {
    name,
    health,

    // Stores `buffer` under `ref`. Same ref + same content → no change.
    async put(ref, buffer) {
      const file = fileOf(ref);
      const expected = sha256(buffer);
      const existing = await fs.readFile(file).catch(() => null);
      if (existing) {
        if (sha256(existing) === expected)
          return { ref, bytes: existing.length, sha256: expected };
        throw new LocalStoreError(
          "REF_TAKEN",
          "A different file is already stored under that name",
        );
      }
      const temp = `${file}.${randomBytes(6).toString("hex")}.part`;
      try {
        await fs.writeFile(temp, buffer, { flag: "wx" });
        const written = await fs.readFile(temp);
        if (sha256(written) !== expected)
          throw new LocalStoreError(
            "INTEGRITY_FAILED",
            "The stored file didn't match the upload",
          );
        await fs.rename(temp, file);
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
      return { ref, bytes: buffer.length, sha256: expected };
    },

    async read(ref) {
      return fs.readFile(fileOf(ref));
    },

    async stat(ref) {
      const info = await fs.stat(fileOf(ref)).catch(() => null);
      return info ? { bytes: info.size, modifiedAt: info.mtime } : null;
    },

    // A byte range for HTTP Range responses (end inclusive).
    stream(ref, { start, end } = {}) {
      return openStream(fileOf(ref), { start, end });
    },

    async verify(ref, expectedSha) {
      const buffer = await fs.readFile(fileOf(ref)).catch(() => null);
      if (!buffer) return { ok: false, reason: "missing" };
      const actual = sha256(buffer);
      return actual === expectedSha
        ? { ok: true, bytes: buffer.length }
        : { ok: false, reason: "checksum mismatch", bytes: buffer.length };
    },

    async remove(ref) {
      await fs.rm(fileOf(ref), { force: true });
      return { removed: true };
    },

    async list() {
      const names = await fs.readdir(root).catch(() => []);
      return names.filter((n) => refPattern.test(n));
    },
  };
};
