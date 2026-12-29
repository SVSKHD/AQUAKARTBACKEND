// Content checks for AR models. File names and declared MIME types are never
// trusted; everything here is read from the bytes. No decoding of meshes or
// textures and no code from the file runs.
import crypto from "node:crypto";

const MB = 1024 * 1024;
export const AR_LIMITS = {
  glbBytes: 5 * MB,
  usdzBytes: 8 * MB,
  triangles: 100000,
  meshes: 200,
  materials: 40,
  textures: 16,
  nodes: 1000,
  // A model's bounding box must match the verified size this closely.
  toleranceMm: 5,
  toleranceRatio: 0.01,
};
export const AR_MIME = {
  glb: "model/gltf-binary",
  usdz: "model/vnd.usdz+zip",
};

// Extensions every target (model-viewer, Scene Viewer, WebXR) reads without
// an extra decoder download.
const ALLOWED_REQUIRED_EXTENSIONS = new Set([
  "KHR_materials_unlit",
  "KHR_texture_transform",
  "KHR_materials_transmission",
  "KHR_materials_ior",
  "KHR_materials_clearcoat",
  "KHR_materials_specular",
]);

const issue = (code, message) => ({ code, message });
export const isGlb = (buffer) =>
  Buffer.isBuffer(buffer) &&
  buffer.length >= 20 &&
  buffer.toString("latin1", 0, 4) === "glTF";
export const isZip = (buffer) =>
  Buffer.isBuffer(buffer) &&
  buffer.length >= 30 &&
  buffer.readUInt32LE(0) === 0x04034b50;
export const sha256 = (buffer) =>
  crypto.createHash("sha256").update(buffer).digest("hex");

// ── Matrices (column-major, as in glTF) ────────────────────────────────────
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const multiply = (a, b) => {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col += 1)
    for (let row = 0; row < 4; row += 1)
      for (let k = 0; k < 4; k += 1)
        out[col * 4 + row] += a[k * 4 + row] * b[col * 4 + k];
  return out;
};
const numbers = (value, size, fallback) =>
  Array.isArray(value) && value.length === size && value.every(Number.isFinite)
    ? value
    : fallback;
const nodeMatrix = (node) => {
  const matrix = numbers(node.matrix, 16, null);
  if (matrix) return matrix;
  const [tx, ty, tz] = numbers(node.translation, 3, [0, 0, 0]);
  const [x, y, z, w] = numbers(node.rotation, 4, [0, 0, 0, 1]);
  const [sx, sy, sz] = numbers(node.scale, 3, [1, 1, 1]);
  return [
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ];
};

const list = (value) => (Array.isArray(value) ? value : []);

const parseGlbJson = (buffer) => {
  if (!isGlb(buffer)) throw new Error("Not a GLB file");
  if (buffer.readUInt32LE(4) !== 2) throw new Error("GLB version must be 2");
  if (buffer.readUInt32LE(8) !== buffer.length)
    throw new Error("GLB length does not match the file (truncated upload?)");
  const jsonLength = buffer.readUInt32LE(12);
  if (buffer.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLength > buffer.length)
    throw new Error("GLB JSON chunk is missing or damaged");
  let binLength = 0;
  const binStart = 20 + jsonLength;
  if (binStart + 8 <= buffer.length) {
    binLength = buffer.readUInt32LE(binStart);
    if (
      buffer.readUInt32LE(binStart + 4) !== 0x004e4942 ||
      binStart + 8 + binLength > buffer.length
    )
      throw new Error("GLB binary chunk is damaged");
  }
  const json = JSON.parse(buffer.toString("utf8", 20, binStart));
  if (!json || typeof json !== "object" || json.asset?.version !== "2.0")
    throw new Error("GLB must contain glTF 2.0");
  return { json, binLength };
};

const primitiveTriangles = (primitive, accessors) => {
  const mode = primitive.mode ?? 4;
  if (mode < 4) return 0;
  const index = primitive.indices ?? primitive.attributes?.POSITION;
  const count = Number(accessors[index]?.count) || 0;
  return mode === 4 ? Math.floor(count / 3) : Math.max(0, count - 2);
};

// Bounding box (metres) and triangle count of the default scene.
const measureScene = (json) => {
  const nodes = list(json.nodes);
  const accessors = list(json.accessors);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let triangles = 0;
  let visits = 0;
  const visit = (index, parent, depth) => {
    const node = nodes[index];
    visits += 1;
    // glTF requires a tree; a cycle or shared child would otherwise never end.
    if (!node || depth > 64 || visits > AR_LIMITS.nodes)
      throw new Error("GLB scene graph is invalid or too large");
    const world = multiply(parent, nodeMatrix(node));
    for (const primitive of list(json.meshes?.[node.mesh]?.primitives)) {
      triangles += primitiveTriangles(primitive, accessors);
      const position = accessors[primitive.attributes?.POSITION];
      const lo = numbers(position?.min, 3, null);
      const hi = numbers(position?.max, 3, null);
      if (!lo || !hi) throw new Error("GLB mesh has no position bounds");
      for (let corner = 0; corner < 8; corner += 1) {
        const p = [0, 1, 2].map((i) => (corner & (1 << i) ? hi[i] : lo[i])); // eslint-disable-line no-bitwise
        for (let row = 0; row < 3; row += 1) {
          const value =
            world[row] * p[0] +
            world[4 + row] * p[1] +
            world[8 + row] * p[2] +
            world[12 + row];
          min[row] = Math.min(min[row], value);
          max[row] = Math.max(max[row], value);
        }
      }
    }
    list(node.children).forEach((child) => visit(child, world, depth + 1));
  };
  list(json.scenes?.[json.scene ?? 0]?.nodes).forEach((index) =>
    visit(index, IDENTITY, 0),
  );
  if (!triangles || !Number.isFinite(min[0]))
    throw new Error("GLB contains no visible geometry");
  return { min, max, triangles };
};

const mm = (value) => Math.round(value * 10000) / 10;

export const validateGlb = (buffer) => {
  const errors = [];
  if (!isGlb(buffer))
    return {
      errors: [issue("GLB_INVALID", "The file is not a GLB model")],
      stats: null,
    };
  if (buffer.length > AR_LIMITS.glbBytes)
    errors.push(
      issue(
        "GLB_TOO_LARGE",
        `GLB must be ${AR_LIMITS.glbBytes / MB} MB or less`,
      ),
    );
  try {
    const { json, binLength } = parseGlbJson(buffer);
    const external = [...list(json.buffers), ...list(json.images)].some(
      (item) =>
        typeof item?.uri === "string" && !/^data:/i.test(item.uri.trim()),
    );
    if (external)
      errors.push(
        issue("GLB_EXTERNAL_REFERENCE", "GLB must not load external files"),
      );
    if ((Number(json.buffers?.[0]?.byteLength) || 0) > binLength + 3)
      errors.push(issue("GLB_INVALID", "GLB binary data is incomplete"));
    const unsupported = list(json.extensionsRequired).filter(
      (name) => !ALLOWED_REQUIRED_EXTENSIONS.has(name),
    );
    if (unsupported.length)
      errors.push(
        issue(
          "GLB_UNSUPPORTED_EXTENSION",
          `Unsupported required extension: ${unsupported.join(", ").slice(0, 200)}`,
        ),
      );
    const { min, max, triangles } = measureScene(json);
    const stats = {
      triangles,
      meshes: list(json.meshes).length,
      materials: list(json.materials).length,
      textures: list(json.textures).length,
      bboxMm: {
        width: mm(max[0] - min[0]),
        height: mm(max[1] - min[1]),
        depth: mm(max[2] - min[2]),
      },
      baseMm: mm(min[1]),
      backMm: mm(min[2]),
    };
    for (const key of ["triangles", "meshes", "materials", "textures"])
      if (stats[key] > AR_LIMITS[key])
        errors.push(
          issue(
            "GLB_TOO_COMPLEX",
            `${stats[key]} ${key}; the limit is ${AR_LIMITS[key]}`,
          ),
        );
    return { errors, stats };
  } catch (error) {
    errors.push(
      issue(
        "GLB_INVALID",
        String(error?.message || "Invalid GLB").slice(0, 200),
      ),
    );
    return { errors, stats: null };
  }
};

const USD_FILE = /\.usd[acz]?$/i;
const USDZ_FILE = /\.(usd|usda|usdc|png|jpe?g)$/i;

// USDZ is an uncompressed zip whose first file is the USD scene and whose
// file data starts on 64-byte boundaries; AR Quick Look needs all three.
export const validateUsdz = (buffer) => {
  const errors = [];
  const fail = (message) => {
    errors.push(issue("USDZ_INVALID", message));
    return { errors, stats: null };
  };
  if (!isZip(buffer)) return fail("The file is not a USDZ model");
  if (buffer.length > AR_LIMITS.usdzBytes)
    errors.push(
      issue(
        "USDZ_TOO_LARGE",
        `USDZ must be ${AR_LIMITS.usdzBytes / MB} MB or less`,
      ),
    );
  // End of central directory: the last 22 bytes, or earlier with a comment.
  let end = buffer.length - 22;
  const stop = Math.max(0, buffer.length - 22 - 65535);
  while (end >= stop && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < stop) return fail("USDZ archive is truncated");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50)
      return fail("USDZ archive directory is damaged");
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    if (flags % 2 === 1) return fail("USDZ must not be encrypted");
    if (method !== 0) return fail("USDZ files must be stored uncompressed");
    if (/^[\\/]|^[a-z]:|(^|[\\/])\.\.([\\/]|$)/i.test(name))
      return fail("USDZ contains an unsafe path");
    if (!USDZ_FILE.test(name))
      return fail(`USDZ contains an unsupported file: ${name.slice(0, 80)}`);
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50)
      return fail("USDZ archive is damaged");
    const data =
      local +
      30 +
      buffer.readUInt16LE(local + 26) +
      buffer.readUInt16LE(local + 28);
    if (data % 64 !== 0) return fail("USDZ files are not 64-byte aligned");
    if (data + size > buffer.length) return fail("USDZ archive is truncated");
    files.push({ name, data, local });
    at +=
      46 +
      nameLength +
      buffer.readUInt16LE(at + 30) +
      buffer.readUInt16LE(at + 32);
  }
  files.sort((a, b) => a.local - b.local);
  if (!files.length || !USD_FILE.test(files[0].name))
    return fail("The first file in a USDZ must be the USD scene");
  const magic = buffer.toString("latin1", files[0].data, files[0].data + 8);
  if (magic !== "PXR-USDC" && !magic.startsWith("#usda"))
    return fail("The USD scene inside the USDZ is not valid");
  return { errors, stats: { files: files.length } };
};

// L and W as printed in the catalogue -> what faces the customer. Some
// products print the depth first, so the front is recorded per product.
export const frontDimensions = (dimensions, frontAxis = "length") => {
  if (!dimensions) return null;
  const { length, width, height } = dimensions;
  return frontAxis === "width"
    ? { width, depth: length, height }
    : { width: length, depth: width, height };
};

export const compareBounds = (bboxMm, dimensions, frontAxis) => {
  const expected = frontDimensions(dimensions, frontAxis);
  if (!bboxMm || !expected) return [];
  return ["width", "height", "depth"].flatMap((axis) => {
    const allowed = Math.max(
      AR_LIMITS.toleranceMm,
      expected[axis] * AR_LIMITS.toleranceRatio,
    );
    return Math.abs(bboxMm[axis] - expected[axis]) > allowed
      ? [
          issue(
            "SCALE_MISMATCH",
            `Model ${axis} is ${bboxMm[axis]} mm; the verified ${axis} is ${expected[axis]} mm`,
          ),
        ]
      : [];
  });
};
