import {
  AR_FRONT_AXES,
  AR_PLACEMENTS,
  AR_SOURCE_TYPES,
} from "../models/productAr.js";
import { AR_STATUSES } from "../services/productAr/view.js";

// Explicit contract of the staff AR endpoints: bodies are read in a service,
// so swagger-autogen cannot infer them.
export const applyProductArDocs = (doc) => {
  const id = {
    name: "id",
    in: "path",
    required: true,
    type: "string",
    description: "Product id",
  };
  const revision = {
    type: "integer",
    description: "Revision from the last read; a stale one is a 409",
  };
  const view = {
    type: "object",
    properties: {
      success: { type: "boolean", example: true },
      data: {
        type: "object",
        properties: {
          productId: { type: "string" },
          status: { type: "string", enum: AR_STATUSES },
          blockers: { type: "array", items: { type: "string" } },
          enabled: { type: "boolean" },
          revision,
        },
      },
    },
  };
  const errors = {
    400: { description: "Invalid input or model file" },
    401: { description: "No valid token" },
    403: { description: "Admin access required" },
    404: { description: "Product not found" },
    409: { description: "Changed by someone else, or not ready" },
  };
  const body = (properties, required = ["revision"]) => ({
    name: "body",
    in: "body",
    required: true,
    schema: { type: "object", required, properties },
  });
  const set = (path, method, summary, parameters, extra = {}) => {
    const key = `/v1/product-ar${path}`;
    doc.paths[key] = {
      ...doc.paths[key],
      [method]: {
        ...doc.paths[key]?.[method],
        tags: doc.paths[key]?.[method]?.tags || ["Products / AR models"],
        summary,
        produces: ["application/json"],
        security: [{ bearerAuth: [] }],
        parameters,
        responses: {
          200: { description: "OK", schema: view },
          ...errors,
          ...extra,
        },
      },
    };
  };
  set("", "get", "AR readiness of the whole catalogue", []);
  set("/{id}", "get", "AR configuration and history of one product", [id]);
  set("/{id}", "put", "Change AR settings (omitted fields stay)", [
    id,
    body({
      revision,
      placement: { type: "string", enum: AR_PLACEMENTS },
      dimensionsMm: {
        type: "object",
        properties: {
          length: { type: "number", example: 380 },
          width: { type: "number", example: 220 },
          height: { type: "number", example: 890 },
        },
      },
      frontAxis: {
        type: "string",
        enum: AR_FRONT_AXES,
        description: "Which printed dimension faces the customer",
      },
      dimensionSource: {
        type: "object",
        properties: {
          type: { type: "string", enum: AR_SOURCE_TYPES },
          reference: { type: "string" },
        },
      },
      verifyDimensions: { type: "boolean" },
      modelFamily: { type: "string" },
      enabled: {
        type: "boolean",
        description: "true needs an approved, valid model",
      },
    }),
  ]);
  const file = (name, description) => ({
    name,
    in: "formData",
    type: "file",
    description,
  });
  set(
    "/{id}/assets",
    "post",
    "Upload or replace model files (withdraws approval)",
    [
      id,
      { name: "revision", in: "formData", type: "integer", required: true },
      file("glb", "GLB, up to 5 MB"),
      file("usdz", "USDZ, up to 8 MB"),
      file("poster", "Image"),
    ],
    {
      413: { description: "File too large" },
      502: { description: "Storage failed" },
    },
  );
  doc.paths["/v1/product-ar/{id}/assets"].post.consumes = [
    "multipart/form-data",
  ];
  set("/{id}/assets/{kind}", "delete", "Remove one model file", [
    id,
    {
      name: "kind",
      in: "path",
      required: true,
      type: "string",
      enum: ["glb", "usdz", "poster"],
    },
    { name: "revision", in: "query", required: true, type: "integer" },
  ]);
  set("/{id}/review", "post", "Approve or reject the current model", [
    id,
    body(
      {
        revision,
        decision: { type: "string", enum: ["approved", "rejected"] },
        note: { type: "string", description: "Required when rejecting" },
      },
      ["revision", "decision"],
    ),
  ]);
  set("/{id}/generation", "post", "Pipeline: report generation progress", [
    id,
    body(
      {
        state: {
          type: "string",
          enum: ["idle", "running", "needs_references", "failed"],
        },
        message: { type: "string" },
        missingReferences: { type: "array", items: { type: "string" } },
      },
      ["state"],
    ),
  ]);
  set("/generation-requests", "post", "Queue models for the offline pipeline", [
    body(
      {
        productIds: {
          type: "array",
          maxItems: 50,
          items: { type: "string" },
        },
      },
      ["productIds"],
    ),
  ]);
  return doc;
};
