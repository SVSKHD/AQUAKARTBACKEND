import cloudinary from "cloudinary";
import AquaProduct from "../../models/product.js";
import {
  AR_FRONT_AXES,
  AR_GENERATION_STATES,
  AR_HISTORY_LIMIT,
  AR_PLACEMENTS,
  AR_SOURCE_TYPES,
} from "../../models/productAr.js";
import {
  compareBounds,
  sha256,
  validateGlb,
  validateUsdz,
} from "../../utils/arAssetValidation.js";
import {
  dimensionProblems,
  extractDimensions,
} from "../../utils/arDimensions.js";
import {
  assertImageBuffer,
  cloudinaryUploadError,
  scheduleMediaCleanup,
} from "../../utils/catalogPhotos.js";
import { activationBlockers, arStatus, hasDimensions } from "./view.js";

const FOLDER = "ar_products";
const ASSET_KINDS = ["glb", "usdz", "poster"];

export const arError = (statusCode, message, extra = {}) =>
  Object.assign(new Error(message), { statusCode, ...extra });

const actorOf = (user) =>
  String(user?.email || user?.name || user?._id || "staff").slice(0, 120);
const plain = (value) =>
  value && typeof value.toObject === "function" ? value.toObject() : value;
const text = (value, max) =>
  typeof value === "string" ? value.trim().slice(0, max) : undefined;

const LIST_FIELDS =
  "title slug sku code brand photos description category subCategory +arModel";
const POPULATE = [
  { path: "category", select: "_id title" },
  { path: "subCategory", select: "_id title category" },
];

const loadProduct = async (id) => {
  const product = await AquaProduct.findById(id, LIST_FIELDS)
    .populate(POPULATE)
    .lean();
  if (!product) throw arError(404, "Product not found");
  return product;
};

// ── Staff view ─────────────────────────────────────────────────────────────
export const staffView = (product, { detail = false } = {}) => {
  const ar = plain(product.arModel) || null;
  const extracted = extractDimensions(product.description);
  const view = {
    productId: String(product._id),
    title: product.title,
    slug: product.slug || null,
    sku: product.sku || product.code || null,
    brand: (product.brand || "").trim(),
    photo: product.photos?.[0]?.secure_url || null,
    category: product.category?.title || null,
    categoryId: product.category?._id ? String(product.category._id) : null,
    subCategory: product.subCategory?.title || null,
    // A subcategory whose parent is another category is a catalogue mistake.
    subCategoryMismatch: Boolean(
      product.subCategory?.category &&
      product.category?._id &&
      String(product.subCategory.category) !== String(product.category._id),
    ),
    status: arStatus(ar),
    blockers: activationBlockers(ar),
    enabled: ar?.enabled === true,
    placement: ar?.placement || null,
    dimensionsMm: hasDimensions(ar) ? ar.dimensionsMm : null,
    frontAxis: ar?.frontAxis || null,
    dimensionsVerified: Boolean(ar?.verifiedAt),
    catalogueDimensions: extracted,
    glb: ar?.glb || null,
    usdz: ar?.usdz || null,
    poster: ar?.poster || null,
    modelVersion: ar?.modelVersion || 0,
    modelFamily: ar?.modelFamily || null,
    validationErrors: ar?.validationErrors || [],
    generation: ar?.generation || { state: "idle", missingReferences: [] },
    review: ar?.review?.decision ? ar.review : null,
    revision: ar?.revision || 0,
    updatedAt: ar?.updatedAt || null,
  };
  if (!detail) return view;
  return {
    ...view,
    dimensionSource: ar?.dimensionSource || null,
    verifiedAt: ar?.verifiedAt || null,
    verifiedBy: ar?.verifiedBy || null,
    photos: (product.photos || []).map((photo) => photo.secure_url),
    history: [...(ar?.history || [])].reverse(),
  };
};

export const getArOverview = async () => {
  const products = await AquaProduct.find({}, LIST_FIELDS)
    .populate(POPULATE)
    .sort({ createdAt: -1 })
    .lean();
  const items = products.map((product) => staffView(product));
  const count = (test) => items.filter(test).length;
  // A model shared by several products is stored once.
  const stored = new Map();
  items.forEach((item) =>
    ASSET_KINDS.forEach((kind) => {
      if (item[kind]?.id) stored.set(item[kind].id, item[kind].bytes || 0);
    }),
  );
  return {
    summary: {
      total: items.length,
      dimensionsComplete: count((i) => i.dimensionsMm && i.dimensionsVerified),
      dimensionsMissing: count(
        (i) => !(i.dimensionsMm && i.dimensionsVerified),
      ),
      modelsGenerated: count((i) => i.glb || i.usdz),
      pendingReview: count((i) =>
        ["ready_for_approval", "pending_validation"].includes(i.status),
      ),
      enabled: count((i) => i.status === "ar_enabled"),
      blocked: count((i) =>
        ["failed", "pending_references"].includes(i.status),
      ),
      storageBytes: [...stored.values()].reduce((sum, n) => sum + n, 0),
    },
    items,
  };
};

export const getArProduct = async (id) =>
  staffView(await loadProduct(id), { detail: true });

// ── Writes ─────────────────────────────────────────────────────────────────
const readRevision = (value) => {
  const revision = Number(value);
  if (value === undefined || value === "" || !Number.isInteger(revision))
    throw arError(400, "revision is required; reload the product first");
  return revision;
};

// Applies one change to arModel only (never to the rest of the product) and
// only if nobody else changed it since `revision`.
const save = async (product, ar, { revision, user, action, detail }) => {
  const now = new Date();
  const next = {
    ...ar,
    revision: revision + 1,
    updatedAt: now,
    history: [
      ...(ar.history || []),
      {
        at: now,
        by: actorOf(user),
        action,
        detail: String(detail || "").slice(0, 1000),
        modelVersion: ar.modelVersion || 0,
      },
    ].slice(-AR_HISTORY_LIMIT),
  };
  const updated = await AquaProduct.findOneAndUpdate(
    {
      _id: product._id,
      // A product without an arModel counts as revision 0.
      "arModel.revision": revision === 0 ? { $in: [null, 0] } : revision,
    },
    { $set: { arModel: next } },
    { new: true, runValidators: true, projection: LIST_FIELDS },
  )
    .populate(POPULATE)
    .lean();
  if (!updated)
    throw arError(
      409,
      "This AR model was changed by someone else. Reload it.",
      {
        code: "AR_REVISION_CONFLICT",
      },
    );
  return staffView(updated, { detail: true });
};

// Any change to what was approved needs a new approval.
const resetApproval = (ar) => {
  ar.enabled = false;
  ar.review = undefined;
};

const revalidate = (ar) => {
  const errors = [];
  if (ar.glb) {
    errors.push(
      ...(ar.verifiedAt
        ? compareBounds(ar.glb.stats?.bboxMm, ar.dimensionsMm, ar.frontAxis)
        : []),
    );
    if (Math.abs(ar.glb.stats?.baseMm || 0) > 5)
      errors.push({
        code: "MODEL_NOT_GROUNDED",
        message: `The model's lowest point must be at height 0; it is at ${ar.glb.stats.baseMm} mm`,
      });
  }
  ar.validationErrors = errors;
};

const readDimensions = (value) => {
  const dimensions = {};
  for (const axis of ["length", "width", "height"])
    dimensions[axis] = Number(value?.[axis]);
  const problems = dimensionProblems(dimensions);
  if (problems.length)
    throw arError(
      400,
      "Enter length, width and height in millimetres (20 to 5000, and not all under 100)",
      { code: problems[0] },
    );
  return dimensions;
};

const pick = (value, allowed, field) => {
  if (!allowed.includes(value))
    throw arError(400, `${field} must be one of: ${allowed.join(", ")}`);
  return value;
};

export const updateArConfig = async (id, body = {}, user = null) => {
  const revision = readRevision(body.revision);
  const product = await loadProduct(id);
  const ar = { ...(product.arModel || {}) };
  const changes = [];

  if (body.placement !== undefined) {
    const placement = pick(body.placement, AR_PLACEMENTS, "placement");
    if (placement !== ar.placement) {
      ar.placement = placement;
      changes.push(`placement: ${placement}`);
      resetApproval(ar);
    }
  }
  if (body.dimensionsMm !== undefined || body.frontAxis !== undefined) {
    const dimensions =
      body.dimensionsMm === undefined
        ? ar.dimensionsMm
        : readDimensions(body.dimensionsMm);
    const frontAxis =
      body.frontAxis === undefined
        ? ar.frontAxis
        : pick(body.frontAxis, AR_FRONT_AXES, "frontAxis");
    const key = (d, axis) => [d?.length, d?.width, d?.height, axis].join("x");
    if (key(dimensions, frontAxis) !== key(ar.dimensionsMm, ar.frontAxis)) {
      ar.dimensionsMm = dimensions;
      ar.frontAxis = frontAxis;
      ar.verifiedAt = undefined;
      ar.verifiedBy = undefined;
      changes.push(`dimensions: ${key(dimensions, frontAxis)}`);
      resetApproval(ar);
    }
  }
  if (body.dimensionSource !== undefined) {
    ar.dimensionSource = {
      type: pick(
        body.dimensionSource?.type,
        AR_SOURCE_TYPES,
        "dimensionSource.type",
      ),
      reference: text(body.dimensionSource?.reference, 500) || "",
    };
  }
  if (body.modelFamily !== undefined)
    ar.modelFamily = text(body.modelFamily, 80) || undefined;

  if (body.verifyDimensions === true && !ar.verifiedAt) {
    if (!hasDimensions(ar) || !ar.frontAxis || !ar.dimensionSource?.type)
      throw arError(
        400,
        "Dimensions, the front side and their source are needed before verifying",
      );
    ar.verifiedAt = new Date();
    ar.verifiedBy = actorOf(user);
    changes.push("dimensions verified");
  } else if (body.verifyDimensions === false && ar.verifiedAt) {
    ar.verifiedAt = undefined;
    ar.verifiedBy = undefined;
    resetApproval(ar);
    changes.push("dimension verification withdrawn");
  }
  revalidate(ar);

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean")
      throw arError(400, "enabled must be true or false");
    if (body.enabled) {
      const blockers = activationBlockers(ar);
      if (ar.review?.decision !== "approved")
        blockers.push("Approve the current model");
      if (blockers.length)
        throw arError(409, `AR can't be enabled yet: ${blockers.join("; ")}`, {
          code: "AR_NOT_READY",
          blockers,
        });
    }
    if (body.enabled !== Boolean(ar.enabled))
      changes.push(body.enabled ? "AR enabled" : "AR disabled");
    ar.enabled = body.enabled;
  }
  return save(product, ar, {
    revision,
    user,
    action: "config",
    detail: changes.join("; ") || "details updated",
  });
};

// Content-addressed names: identical files are stored once, and a new version
// always has a new URL, so it can be cached for good.
const uploadAsset = (kind, buffer) => {
  const hash = sha256(buffer);
  const options =
    kind === "poster"
      ? { public_id: `${FOLDER}/${hash.slice(0, 32)}`, resource_type: "image" }
      : {
          public_id: `${FOLDER}/${hash.slice(0, 32)}.${kind}`,
          resource_type: "raw",
        };
  return new Promise((resolve, reject) => {
    const stream = cloudinary.v2.uploader.upload_stream(
      { ...options, overwrite: false },
      (error, result) => {
        if (error || !result) {
          reject(cloudinaryUploadError(error, { folder: FOLDER }));
          return;
        }
        resolve({
          id: result.public_id,
          secure_url: result.secure_url,
          bytes: buffer.length,
          sha256: hash,
          uploadedAt: new Date(),
        });
      },
    );
    stream.end(buffer);
  });
};

export const uploadArAssets = async (id, { files, body, user }) => {
  const revision = readRevision(body?.revision);
  const given = ASSET_KINDS.filter((kind) => files?.[kind]?.buffer?.length);
  if (!given.length) throw arError(400, "Choose a GLB, USDZ or poster file");

  // Every file is checked before anything is uploaded.
  const stats = {};
  const problems = [];
  if (files.glb) {
    const result = validateGlb(files.glb.buffer);
    problems.push(...result.errors);
    stats.glb = result.stats;
  }
  if (files.usdz) {
    const result = validateUsdz(files.usdz.buffer);
    problems.push(...result.errors);
    stats.usdz = result.stats;
  }
  if (files.poster)
    assertImageBuffer(files.poster.buffer, files.poster.mimetype);
  if (problems.length)
    throw arError(
      problems.some((p) => p.code.endsWith("TOO_LARGE")) ? 413 : 400,
      problems.map((p) => p.message).join("; "),
      { code: problems[0].code, validationErrors: problems },
    );

  const product = await loadProduct(id);
  if ((product.arModel?.revision || 0) !== revision)
    throw arError(
      409,
      "This AR model was changed by someone else. Reload it.",
      {
        code: "AR_REVISION_CONFLICT",
      },
    );
  const ar = { ...(product.arModel || {}) };
  const uploaded = [];
  const replaced = [];
  try {
    for (const kind of given) {
      const asset = await uploadAsset(kind, files[kind].buffer);
      uploaded.push(asset);
      if (ar[kind] && ar[kind].id !== asset.id) replaced.push(ar[kind]);
      ar[kind] = { ...asset, stats: stats[kind] || undefined };
    }
    if (files.glb || files.usdz) {
      ar.modelVersion = (ar.modelVersion || 0) + 1;
      resetApproval(ar);
      ar.generation = { state: "idle", updatedAt: new Date() };
    }
    if (body.modelFamily !== undefined)
      ar.modelFamily = text(body.modelFamily, 80) || undefined;
    revalidate(ar);
    const view = await save(product, ar, {
      revision,
      user,
      action: "upload",
      detail: `Uploaded ${given.join(", ")}`,
    });
    scheduleMediaCleanup(replaced);
    return view;
  } catch (error) {
    // Reference-checked: an identical file may already belong to a product.
    scheduleMediaCleanup(uploaded);
    throw error;
  }
};

export const removeArAsset = async (id, kind, { body, user }) => {
  pick(kind, ASSET_KINDS, "asset");
  const revision = readRevision(body?.revision);
  const product = await loadProduct(id);
  const ar = { ...(product.arModel || {}) };
  const removed = ar[kind];
  if (!removed) throw arError(404, `This product has no ${kind} file`);
  delete ar[kind];
  if (kind !== "poster") resetApproval(ar);
  revalidate(ar);
  const view = await save(product, ar, {
    revision,
    user,
    action: "remove",
    detail: `Removed ${kind}`,
  });
  scheduleMediaCleanup([removed]);
  return view;
};

export const reviewArModel = async (id, body = {}, user = null) => {
  const revision = readRevision(body.revision);
  const decision = pick(body.decision, ["approved", "rejected"], "decision");
  const note = text(body.note, 1000) || "";
  if (decision === "rejected" && !note)
    throw arError(400, "Say what is wrong with the model");
  const product = await loadProduct(id);
  const ar = { ...(product.arModel || {}) };
  if (decision === "approved") {
    const blockers = activationBlockers(ar);
    if (blockers.length)
      throw arError(409, `Can't approve yet: ${blockers.join("; ")}`, {
        code: "AR_NOT_READY",
        blockers,
      });
  } else {
    if (!ar.glb && !ar.usdz) throw arError(409, "There is no model to reject");
    ar.enabled = false;
  }
  ar.review = { decision, note, at: new Date(), by: actorOf(user) };
  return save(product, ar, { revision, user, action: decision, detail: note });
};

// ── Generation queue ───────────────────────────────────────────────────────
// The API never runs Blender: requests wait here for the offline pipeline.
export const requestGeneration = async (productIds, user) => {
  if (
    !Array.isArray(productIds) ||
    !productIds.length ||
    productIds.length > 50 ||
    !productIds.every((id) => /^[a-f\d]{24}$/i.test(String(id)))
  )
    throw arError(400, "Send 1 to 50 product ids");
  const results = [];
  for (const id of new Set(productIds.map(String))) {
    try {
      const product = await loadProduct(id);
      const ar = { ...(product.arModel || {}) };
      const status = arStatus(ar);
      if (
        status === "pending_dimensions" ||
        !hasDimensions(ar) ||
        !ar.verifiedAt
      )
        throw arError(409, "Dimensions are not verified");
      if (!ar.placement) throw arError(409, "Placement is not set");
      if (status === "generating") throw arError(409, "Already requested");
      ar.generation = {
        state: "requested",
        requestedAt: new Date(),
        requestedBy: actorOf(user),
        updatedAt: new Date(),
      };
      const view = await save(product, ar, {
        revision: ar.revision || 0,
        user,
        action: "generation_requested",
      });
      results.push({ productId: id, accepted: true, status: view.status });
    } catch (error) {
      if (!error.statusCode) throw error;
      results.push({ productId: id, accepted: false, reason: error.message });
    }
  }
  return results;
};

export const reportGeneration = async (id, body = {}, user = null) => {
  const state = pick(body.state, AR_GENERATION_STATES, "state");
  if (state === "requested")
    throw arError(400, "Use generation-requests to request a model");
  const product = await loadProduct(id);
  const ar = { ...(product.arModel || {}) };
  const missing = Array.isArray(body.missingReferences)
    ? body.missingReferences.slice(0, 20).map((m) => String(m).slice(0, 200))
    : [];
  if (state === "needs_references" && !missing.length)
    throw arError(400, "List the missing reference views");
  ar.generation = {
    ...ar.generation,
    state,
    message: text(body.message, 1000) || "",
    missingReferences: missing,
    updatedAt: new Date(),
  };
  return save(product, ar, {
    revision: ar.revision || 0,
    user,
    action: `generation_${state}`,
    detail: ar.generation.message || missing.join("; "),
  });
};
