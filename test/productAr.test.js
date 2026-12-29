import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import cloudinary from "cloudinary";
import productRoutes from "../src/routes/product.js";
import productArRoutes from "../src/routes/productAr.js";
import AquaProduct from "../src/models/product.js";
import AquaCategory from "../src/models/category.js";
import AquaSubCategory from "../src/models/sub-category.js";
import AquaBlog from "../src/models/blog.js";
import AquaAdminUser from "../src/models/crm/adminUser.js";
import { settleMediaCleanup } from "../src/utils/catalogPhotos.js";
import { extractDimensions } from "../src/utils/arDimensions.js";
import {
  AR_LIMITS,
  compareBounds,
  validateGlb,
  validateUsdz,
} from "../src/utils/arAssetValidation.js";
import { publicProduct } from "../src/utils/publicProduct.js";
import { arStatus } from "../src/services/productAr/view.js";
import { makeGlb, makeUsdz } from "./support/arFixtures.js";

// Models and Cloudinary are mocked; nothing reaches MongoDB or Cloudinary.
const ID = "64b000000000000000000001";
const OTHER = "64b000000000000000000002";
const ADMIN = "64b0000000000000000000aa";
const OWN = "https://res.cloudinary.com/aquakartproducts";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const DESCRIPTION = "<h4>Dimensions(mm)</h4><p>380 (L) x 220 (W) x 890 (H)</p>";

const setup = async (t) => {
  process.env.JWT_SECRET ||= "test-secret-ar";
  cloudinary.v2.config({ cloud_name: "aquakartproducts" });
  const state = {
    db: new Map(),
    uploads: [],
    destroyed: [],
    failUpload: false,
    failWrite: null,
    role: 1,
  };
  const add = (id, extra = {}) =>
    state.db.set(id, {
      _id: id,
      title: `Product ${id.slice(-1)}`,
      description: DESCRIPTION,
      brand: "Kent",
      price: 100,
      stock: 1,
      dpPrice: 50,
      photos: [],
      arPhotos: [],
      ...extra,
    });
  add(ID);
  add(OTHER);
  const query = (value) => {
    const q = {
      populate: () => q,
      select: () => q,
      sort: () => q,
      limit: () => q,
      lean: () => q,
      then: (ok, bad) => Promise.resolve(value).then(ok, bad),
    };
    return q;
  };
  // Like Mongoose, arModel is returned only when it is asked for.
  const project = (doc, fields) => {
    if (!doc) return null;
    const copy = structuredClone(doc);
    if (!String(fields || "").includes("+arModel")) delete copy.arModel;
    return copy;
  };
  const all = () => [...state.db.values()];
  t.mock.method(AquaProduct, "findById", (id, fields) =>
    query(project(state.db.get(String(id)), fields)),
  );
  t.mock.method(AquaProduct, "find", (_f, fields) =>
    query(all().map((doc) => project(doc, fields))),
  );
  t.mock.method(AquaProduct, "findOne", (filter, fields) =>
    query(project(state.db.get(filter.slug ? ID : ""), fields)),
  );
  t.mock.method(AquaProduct, "findOneAndUpdate", (filter, update, options) => {
    if (state.failWrite) return query(Promise.reject(state.failWrite));
    const doc = state.db.get(String(filter._id));
    const want = filter["arModel.revision"];
    const current = doc?.arModel?.revision;
    const matches =
      typeof want === "number"
        ? current === want
        : current === undefined || current === 0;
    if (!doc || !matches) return query(null);
    doc.arModel = structuredClone(update.$set.arModel);
    return query(project(doc, options.projection));
  });
  t.mock.method(AquaProduct, "findByIdAndDelete", async (id) =>
    state.db.delete(String(id)),
  );
  t.mock.method(AquaProduct, "updateMany", async () => ({}));
  t.mock.method(AquaBlog, "updateMany", async () => ({}));
  for (const Model of [AquaCategory, AquaSubCategory, AquaBlog])
    t.mock.method(Model, "exists", async () => null);
  t.mock.method(AquaProduct, "exists", async ({ $or }) => {
    const wanted = $or.flatMap(Object.entries);
    return all().some((doc) =>
      wanted.some(([path, value]) => {
        const got = path
          .split(".")
          .reduce(
            (at, key) =>
              Array.isArray(at) ? at.map((x) => x[key]) : at?.[key],
            doc,
          );
        return Array.isArray(got) ? got.includes(value) : got === value;
      }),
    )
      ? { _id: "x" }
      : null;
  });
  t.mock.method(AquaAdminUser, "findById", () => ({
    populate: async () => ({
      _id: ADMIN,
      role: state.role,
      status: "active",
      email: "staff@example.test",
    }),
  }));
  t.mock.method(cloudinary.v2.uploader, "upload_stream", (options, done) => ({
    end: () => {
      if (state.failUpload) {
        done({ message: "boom", http_code: 500 });
        return;
      }
      state.uploads.push(options);
      done(null, {
        public_id: options.public_id,
        secure_url: `${OWN}/${options.resource_type}/upload/v1/${options.public_id}`,
      });
    },
  }));
  t.mock.method(cloudinary.v2.uploader, "destroy", async (id, options) => {
    state.destroyed.push({ id, ...options });
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", productRoutes);
  app.use("/v1", productArRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = jwt.sign({ _id: ADMIN }, process.env.JWT_SECRET);
  const call = async (method, path, body, { auth = true } = {}) => {
    const form = body instanceof FormData;
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/v1/${path}`,
      {
        method,
        headers: {
          ...(auth ? { authorization: `Bearer ${token}` } : {}),
          ...(form || !body ? {} : { "content-type": "application/json" }),
        },
        body: form || !body ? body : JSON.stringify(body),
      },
    );
    const json = await response.json();
    return { status: response.status, json, data: json.data };
  };
  const upload = (files, revision, id = ID) => {
    const form = new FormData();
    if (revision !== undefined) form.set("revision", String(revision));
    Object.entries(files).forEach(([kind, buffer]) =>
      form.set(kind, new Blob([buffer]), `any-name.${kind}`),
    );
    return call("POST", `product-ar/${id}/assets`, form);
  };
  const configure = (id = ID, revision = 0) =>
    call("PUT", `product-ar/${id}`, {
      revision,
      placement: "wall",
      dimensionsMm: { length: 380, width: 220, height: 890 },
      frontAxis: "length",
      dimensionSource: { type: "catalogue", reference: "Product description" },
      verifyDimensions: true,
    });
  const approveAndEnable = async (id = ID) => {
    await configure(id);
    await upload({ glb: makeGlb(), usdz: makeUsdz() }, 1, id);
    await call("POST", `product-ar/${id}/review`, {
      revision: 2,
      decision: "approved",
    });
    return call("PUT", `product-ar/${id}`, { revision: 3, enabled: true });
  };
  return { state, call, upload, configure, approveAndEnable };
};

test("dimensions: common formats are normalised to mm", () => {
  const read = (html) => extractDimensions(html);
  assert.deepEqual(read(DESCRIPTION).dimensionsMm, {
    length: 380,
    width: 220,
    height: 890,
  });
  assert.equal(read(DESCRIPTION).status, "ok");
  assert.deepEqual(
    read("Dimensions: 38 (L) x 22 (W) x 89 (H) cm").dimensionsMm,
    { length: 380, width: 220, height: 890 },
  );
  assert.deepEqual(read("Size: Dia 232 x H 1005 mm"), {
    status: "ok",
    dimensionsMm: { length: 232, width: 232, height: 1005 },
    diameterMm: 232,
    unit: "mm",
    sourceText: "Dia 232 x H 1005 mm",
    issues: [],
  });
});

test("dimensions: doubtful values are flagged, never corrected", () => {
  const issues = (html) => extractDimensions(html).issues;
  assert.deepEqual(issues("<p>No size here</p>"), ["DIMENSIONS_MISSING"]);
  assert.deepEqual(issues("Dimensions (mm)<br>52 (L) x 34 (W) x 68 (H)"), [
    "DIMENSIONS_IMPLAUSIBLE",
  ]);
  assert.ok(issues("Dimensions: 215 x 140 x 820").includes("UNIT_MISSING"));
  assert.ok(
    issues("Dimensions: 215 x 140 x 820 mm").includes("AXES_UNLABELLED"),
  );
  assert.ok(
    issues(
      "Dimensions (mm)<br>10 (L) x 200 (W) x 300 (H)<br>Dimensions (mm)<br>400 (L) x 200 (W) x 300 (H)",
    ).includes("CONFLICTING_VALUES"),
  );
});

test("dimensions: hostile input finishes quickly", () => {
  const start = Date.now();
  extractDimensions(`Dimensions ${"1".repeat(50000)}`);
  extractDimensions(`Dimensions ${"1 x ".repeat(20000)}`);
  extractDimensions("<".repeat(50000));
  assert.ok(Date.now() - start < 3000);
});

test("GLB: measured from content; damaged and unsafe files are refused", () => {
  const good = validateGlb(makeGlb());
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.stats.bboxMm, { width: 380, height: 890, depth: 220 });
  const code = (buffer) => validateGlb(buffer).errors[0]?.code;
  assert.equal(code(Buffer.from("<html>not a model</html>")), "GLB_INVALID");
  assert.equal(code(makeGlb().subarray(0, 100)), "GLB_INVALID");
  assert.equal(
    code(
      makeGlb({
        mutate: (json) => ({
          ...json,
          images: [{ uri: "https://x.test/a.png" }],
        }),
      }),
    ),
    "GLB_EXTERNAL_REFERENCE",
  );
  assert.equal(
    code(
      makeGlb({
        mutate: (json) => ({
          ...json,
          extensionsRequired: ["KHR_draco_mesh_compression"],
        }),
      }),
    ),
    "GLB_UNSUPPORTED_EXTENSION",
  );
  // A node that is its own child must not loop forever.
  assert.equal(
    code(
      makeGlb({
        mutate: (json) => ({ ...json, nodes: [{ mesh: 0, children: [0] }] }),
      }),
    ),
    "GLB_INVALID",
  );
  assert.equal(
    code(
      makeGlb({
        mutate: (json) => {
          json.accessors[0].count = (AR_LIMITS.triangles + 1) * 3;
          return json;
        },
      }),
    ),
    "GLB_TOO_COMPLEX",
  );
});

test("GLB: size is compared with the front the staff chose", () => {
  const box = { width: 245, height: 420, depth: 445 };
  const dims = { length: 445, width: 245, height: 420 };
  assert.deepEqual(compareBounds(box, dims, "width"), []);
  assert.equal(compareBounds(box, dims, "length").length, 2);
});

test("USDZ: needs a USD scene, stored and aligned", () => {
  assert.deepEqual(validateUsdz(makeUsdz()).errors, []);
  for (const bad of [
    Buffer.from("PK nope"),
    makeUsdz({ method: 8 }),
    makeUsdz({ aligned: false }),
    makeUsdz({ name: "../a.usdc" }),
    makeUsdz({ name: "run.js" }),
    makeUsdz({ name: "a.png" }),
    makeUsdz({ content: "garbage!" }),
    makeUsdz().subarray(0, 120),
  ])
    assert.equal(validateUsdz(bad).errors[0]?.code, "USDZ_INVALID");
});

test("AR admin routes reject anonymous and non-admin callers", async (t) => {
  const { call, state } = await setup(t);
  const routes = [
    ["GET", "product-ar"],
    ["GET", `product-ar/${ID}`],
    ["PUT", `product-ar/${ID}`],
    ["POST", `product-ar/${ID}/assets`],
    ["DELETE", `product-ar/${ID}/assets/glb`],
    ["POST", `product-ar/${ID}/review`],
    ["POST", `product-ar/${ID}/generation`],
    ["POST", "product-ar/generation-requests"],
  ];
  for (const [method, path] of routes)
    assert.equal(
      (await call(method, path, undefined, { auth: false })).status,
      401,
    );
  state.role = 0;
  for (const [method, path] of routes)
    assert.equal((await call(method, path)).status, 403);
});

test("full flow: verify, upload, approve, enable; public sees only safe data", async (t) => {
  const { call, configure, upload, state } = await setup(t);
  const overview = await call("GET", "product-ar");
  assert.equal(overview.data.summary.total, 2);
  assert.equal(overview.data.items[0].status, "pending_dimensions");

  assert.equal((await configure()).data.status, "ready_for_generation");
  const up = await upload({ glb: makeGlb(), usdz: makeUsdz() }, 1);
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.data.status, "ready_for_approval");
  assert.deepEqual(
    state.uploads.map((u) => [u.resource_type, u.overwrite]),
    [
      ["raw", false],
      ["raw", false],
    ],
  );
  // Not public before approval, and approval alone doesn't publish.
  assert.equal(
    (await call("PUT", `product-ar/${ID}`, { revision: 2, enabled: true }))
      .status,
    409,
  );
  const approved = await call("POST", `product-ar/${ID}/review`, {
    revision: 2,
    decision: "approved",
  });
  assert.equal(approved.data.status, "disabled");
  const view = async () =>
    (await call("GET", `product/${ID}`, undefined, { auth: false })).data;
  assert.equal((await view()).ar, undefined);

  const enabled = await call("PUT", `product-ar/${ID}`, {
    revision: 3,
    enabled: true,
  });
  assert.equal(enabled.data.status, "ar_enabled");
  const live = await view();
  assert.deepEqual(Object.keys(live.ar).sort(), [
    "dimensionsMm",
    "glb",
    "placement",
    "posterUrl",
    "usdz",
    "version",
  ]);
  assert.deepEqual(live.ar.dimensionsMm, {
    width: 380,
    depth: 220,
    height: 890,
  });
  assert.equal(live.arModel, undefined);
  assert.ok(!JSON.stringify(live).includes("staff@example.test"));
  // Lists never carry AR data.
  const list = await call("GET", "all-products", undefined, { auth: false });
  assert.ok(!JSON.stringify(list.json).includes("arModel"));

  const off = await call("PUT", `product-ar/${ID}`, {
    revision: 4,
    enabled: false,
  });
  assert.equal(off.data.status, "disabled");
  assert.equal((await view()).ar, undefined);
});

test("changing size, placement or a model withdraws approval", async (t) => {
  const { call, approveAndEnable, upload } = await setup(t);
  assert.equal((await approveAndEnable()).data.status, "ar_enabled");
  const moved = await call("PUT", `product-ar/${ID}`, {
    revision: 4,
    placement: "floor",
  });
  assert.equal(moved.data.enabled, false);
  assert.equal(moved.data.status, "ready_for_approval");
  const resized = await call("PUT", `product-ar/${ID}`, {
    revision: 5,
    dimensionsMm: { length: 400, width: 220, height: 890 },
    verifyDimensions: true,
  });
  assert.equal(resized.data.status, "pending_validation");
  assert.equal(resized.data.validationErrors[0].code, "SCALE_MISMATCH");
  const fixed = await upload({ glb: makeGlb({ size: [0.4, 0.89, 0.22] }) }, 6);
  assert.equal(fixed.data.status, "ready_for_approval");
  assert.equal(fixed.data.modelVersion, 2);
});

test("partial edits keep everything else", async (t) => {
  const { call, configure } = await setup(t);
  await configure();
  const { data } = await call("PUT", `product-ar/${ID}`, {
    revision: 1,
    modelFamily: "cartridge-softener",
  });
  assert.equal(data.placement, "wall");
  assert.equal(data.dimensionsVerified, true);
  assert.equal(data.modelFamily, "cartridge-softener");
});

test("bad input is refused before anything is uploaded or saved", async (t) => {
  const { call, upload, configure, state } = await setup(t);
  await configure();
  const bad = [
    [{ dimensionsMm: { length: 0, width: 1, height: 2 } }, 400],
    [{ dimensionsMm: { length: 52, width: 34, height: 68 } }, 400],
    [{ placement: "ceiling" }, 400],
    [{ frontAxis: "height" }, 400],
    [{ enabled: "yes" }, 400],
  ];
  for (const [body, status] of bad)
    assert.equal(
      (await call("PUT", `product-ar/${ID}`, { revision: 1, ...body })).status,
      status,
    );
  assert.equal(
    (await call("PUT", `product-ar/${ID}`, { placement: "wall" })).status,
    400,
  );
  assert.equal((await call("GET", "product-ar/nope")).status, 400);
  assert.equal((await call("GET", `product-ar/${"f".repeat(24)}`)).status, 404);
  assert.equal((await upload({ glb: Buffer.from("MZ exe") }, 1)).status, 400);
  assert.equal(
    (await upload({ glb: makeGlb(), usdz: Buffer.from("x") }, 1)).status,
    400,
  );
  assert.equal((await upload({ glb: Buffer.alloc(9 << 20) }, 1)).status, 413); // eslint-disable-line no-bitwise
  assert.equal((await upload({ other: PNG }, 1)).status, 400);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.db.get(ID).arModel.revision, 1);
});

test("a stale tab can't overwrite or approve", async (t) => {
  const { call, configure, upload } = await setup(t);
  await configure();
  await upload({ glb: makeGlb(), usdz: makeUsdz() }, 1);
  const stale = await call("POST", `product-ar/${ID}/review`, {
    revision: 1,
    decision: "approved",
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "AR_REVISION_CONFLICT");
});

test("rejecting needs a reason and blocks publishing", async (t) => {
  const { call, configure, upload } = await setup(t);
  await configure();
  await upload({ glb: makeGlb(), usdz: makeUsdz() }, 1);
  const review = (body) =>
    call("POST", `product-ar/${ID}/review`, { revision: 2, ...body });
  assert.equal((await review({ decision: "rejected" })).status, 400);
  const { data } = await review({ decision: "rejected", note: "Wrong tap" });
  assert.equal(data.status, "pending_validation");
  assert.equal(data.history[0].action, "rejected");
});

test("replacing and removing keep a model another product uses", async (t) => {
  const { call, configure, upload, state } = await setup(t);
  await configure(ID);
  await configure(OTHER);
  await upload({ glb: makeGlb() }, 1, ID);
  await upload({ glb: makeGlb() }, 1, OTHER);
  const shared = state.db.get(ID).arModel.glb.id;
  assert.equal(state.db.get(OTHER).arModel.glb.id, shared);
  assert.equal(
    (await call("GET", "product-ar")).data.summary.storageBytes,
    makeGlb().length,
  );
  const removed = await call(
    "DELETE",
    `product-ar/${ID}/assets/glb?revision=2`,
  );
  assert.equal(removed.data.glb, null);
  await settleMediaCleanup();
  assert.deepEqual(state.destroyed, []);
  await upload(
    { glb: makeGlb({ mutate: (j) => ({ ...j, extras: 1 }) }) },
    2,
    OTHER,
  );
  await settleMediaCleanup();
  assert.deepEqual(state.destroyed, [{ id: shared, resource_type: "raw" }]);
});

test("deleting a product removes its own AR files", async (t) => {
  const { call, configure, upload, state } = await setup(t);
  await configure();
  await upload({ glb: makeGlb() }, 1);
  const { id } = state.db.get(ID).arModel.glb;
  assert.equal((await call("DELETE", `product/${ID}`)).status, 200);
  await settleMediaCleanup();
  assert.deepEqual(state.destroyed, [{ id, resource_type: "raw" }]);
});

test("storage and database failures leave the record intact", async (t) => {
  const { configure, upload, state } = await setup(t);
  t.mock.method(console, "error", () => {});
  await configure();
  state.failUpload = true;
  assert.equal((await upload({ glb: makeGlb() }, 1)).status, 502);
  state.failUpload = false;
  state.failWrite = Object.assign(new Error("secret host down"), {
    name: "MongoNetworkError",
  });
  const failed = await upload({ glb: makeGlb() }, 1);
  assert.equal(failed.status, 500);
  assert.ok(!JSON.stringify(failed.json).includes("secret"));
  await settleMediaCleanup();
  assert.equal(state.destroyed.length, 1);
  assert.equal(state.db.get(ID).arModel.glb, undefined);
});

test("generation requests take only eligible products", async (t) => {
  const { call, configure } = await setup(t);
  await configure(ID);
  const { data } = await call("POST", "product-ar/generation-requests", {
    productIds: [ID, OTHER],
  });
  assert.deepEqual(
    data.map((r) => r.accepted),
    [true, false],
  );
  const missing = await call("POST", `product-ar/${ID}/generation`, {
    state: "needs_references",
    missingReferences: ["Rear view"],
  });
  assert.equal(missing.data.status, "pending_references");
  const failed = await call("POST", `product-ar/${ID}/generation`, {
    state: "failed",
    message: "Export error",
  });
  assert.equal(failed.data.status, "failed");
});

test("legacy: product edits can't set arModel, [] keeps arPhotos, junk is refused", async (t) => {
  const { call, state } = await setup(t);
  const existing = {
    id: "ar_products/a",
    secure_url: `${OWN}/raw/upload/v1/ar_products/a.glb`,
    delivery_url: "x",
  };
  state.db.get(ID).arPhotos = [existing];
  let saved;
  t.mock.method(AquaProduct, "findByIdAndUpdate", async (_id, update) => {
    saved = update;
    return { ...update, populate: async () => {} };
  });
  const response = await call("PUT", `product-update/${ID}`, {
    title: "New",
    arPhotos: [],
    arModel: { enabled: true },
    "arModel.enabled": true,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(saved.arPhotos, [existing]);
  assert.ok(!Object.keys(saved).some((key) => key.startsWith("arModel")));
  const junk = await call("PUT", `product-update/${ID}`, {
    arPhotos: [
      `data:text/html;base64,${Buffer.from("<script>").toString("base64")}`,
    ],
  });
  assert.equal(junk.status, 400);
  // Records from before this feature read exactly as they did.
  assert.equal(arStatus(undefined), "pending_dimensions");
  assert.deepEqual(publicProduct({ title: "Old" }), { title: "Old" });
});
