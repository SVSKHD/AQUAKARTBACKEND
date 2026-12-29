import { frontDimensions, AR_MIME } from "../../utils/arAssetValidation.js";

export const AR_STATUSES = [
  "pending_dimensions",
  "pending_references",
  "ready_for_generation",
  "generating",
  "pending_validation",
  "ready_for_approval",
  "ar_enabled",
  "disabled",
  "failed",
];

export const hasDimensions = (ar) =>
  ["length", "width", "height"].every(
    (axis) => Number(ar?.dimensionsMm?.[axis]) > 0,
  );

// What still blocks public AR, in plain words.
export const activationBlockers = (ar) => {
  const blockers = [];
  if (!hasDimensions(ar) || !ar?.verifiedAt)
    blockers.push("Verify the product dimensions");
  if (!ar?.frontAxis) blockers.push("Choose which dimension is the front");
  if (!ar?.placement) blockers.push("Choose the placement type");
  if (!ar?.glb?.secure_url) blockers.push("Upload a GLB model");
  if (!ar?.usdz?.secure_url) blockers.push("Upload a USDZ model");
  if (ar?.validationErrors?.length) blockers.push("Fix the model validation");
  return blockers;
};

// Derived, never stored, so it cannot disagree with the data behind it.
export const arStatus = (ar) => {
  if (!ar) return "pending_dimensions";
  const blockers = activationBlockers(ar);
  const approved = ar.review?.decision === "approved";
  if (ar.enabled && approved && !blockers.length) return "ar_enabled";
  const state = ar.generation?.state;
  if (state === "failed") return "failed";
  if (!hasDimensions(ar) || !ar.verifiedAt) return "pending_dimensions";
  if (state === "requested" || state === "running") return "generating";
  if (state === "needs_references") return "pending_references";
  if (!ar.glb && !ar.usdz) return "ready_for_generation";
  if (blockers.length || ar.review?.decision === "rejected")
    return "pending_validation";
  return approved ? "disabled" : "ready_for_approval";
};

/**
 * The only AR data anonymous callers may see, or null when AR is not live.
 * No source, reviewer, history or validation details.
 */
export const publicAr = (ar) => {
  if (arStatus(ar) !== "ar_enabled") return null;
  return {
    placement: ar.placement,
    dimensionsMm: frontDimensions(ar.dimensionsMm, ar.frontAxis),
    glb: { url: ar.glb.secure_url, type: AR_MIME.glb, bytes: ar.glb.bytes },
    usdz: { url: ar.usdz.secure_url, type: AR_MIME.usdz, bytes: ar.usdz.bytes },
    posterUrl: ar.poster?.secure_url || null,
    version: ar.modelVersion,
  };
};
