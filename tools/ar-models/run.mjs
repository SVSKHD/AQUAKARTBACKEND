#!/usr/bin/env node
// Resumable model builder: catalogue -> Blender -> validation -> report.
//   node tools/ar-models/run.mjs --blender <path> --out <dir> [--only key,key] [--force]
// One Blender at a time, 4 threads, low priority. Reads the public catalogue;
// never writes to the API or to storage.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractDimensions } from "../../src/utils/arDimensions.js";
import {
  compareBounds,
  frontDimensions,
  validateGlb,
  validateUsdz,
} from "../../src/utils/arAssetValidation.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : args[at + 1];
};
const blender = option("blender", process.env.BLENDER_PATH || "blender");
const out = path.resolve(option("out", "ar-models-output"));
const only = option("only", "")?.split(",").filter(Boolean) || [];
const force = args.includes("--force");
const api = option("api", "https://api.aquakart.co.in/v1").replace(/\/$/, "");

const sha = (...parts) => {
  const hash = crypto.createHash("sha256");
  parts.forEach((part) => hash.update(part));
  return hash.digest("hex");
};
const readJson = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
};
const download = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return Buffer.from(await response.arrayBuffer());
};

const runBlender = (specFile, photo, dir) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      blender,
      [
        "-b",
        "--factory-startup",
        "-t",
        "4",
        "--python-exit-code",
        "1",
        "--python",
        path.join(HERE, "build.py"),
        "--",
        specFile,
        photo,
        dir,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      // The build still works at normal priority.
    }
    let log = "";
    child.stdout.on("data", (chunk) => (log += chunk));
    child.stderr.on("data", (chunk) => (log += chunk));
    const timer = setTimeout(() => child.kill(), 10 * 60 * 1000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(log);
      else reject(new Error(log.split("\n").slice(-25).join("\n")));
    });
  });

const sourceHash = async (family) =>
  sha(
    ...(await Promise.all(
      [
        "build.py",
        "kit.py",
        `families/${family}.py`,
        // The brine-tank softener reuses the vessel.
        "families/frp_vessel.py",
      ].map((file) => fs.readFile(path.join(HERE, file))),
    )),
  );

const buildOne = async (spec, photoBase) => {
  const dir = path.join(out, spec.key);
  await fs.mkdir(dir, { recursive: true });
  const { data: product } = JSON.parse(
    await download(`${api}/product/${spec.productId}`),
  );
  const catalogue = extractDimensions(product.description);
  const same = ["length", "width", "height"].every(
    (axis) => catalogue.dimensionsMm?.[axis] === spec.expectedMm[axis],
  );
  if (catalogue.status !== "ok" || !same)
    throw new Error(
      `Catalogue dimensions (${catalogue.sourceText || "none"}) don't match specs.json`,
    );
  const photo = await download(photoBase + spec.photo);
  const job = { ...spec, frontMm: frontDimensions(spec.expectedMm, spec.frontAxis) };
  const fingerprint = sha(
    JSON.stringify(job),
    photo,
    await sourceHash(spec.family),
  );
  const previous = await readJson(path.join(dir, "result.json"));
  const files = ["model.glb", "model.usdz"].map((f) => path.join(dir, f));
  const present = (
    await Promise.all(files.map((f) => fs.stat(f).catch(() => null)))
  ).every(Boolean);
  if (!force && present && previous?.fingerprint === fingerprint)
    return { ...previous, skipped: true };

  const photoFile = path.join(dir, "reference.png");
  const specFile = path.join(dir, "spec.json");
  await fs.writeFile(photoFile, photo);
  await fs.writeFile(specFile, JSON.stringify(job, null, 2));
  const started = Date.now();
  await runBlender(specFile, photoFile, dir);
  const [glb, usdz] = await Promise.all(files.map((f) => fs.readFile(f)));
  const g = validateGlb(glb);
  const u = validateUsdz(usdz);
  const info = await readJson(path.join(dir, "blender.json"));
  const errors = [
    ...g.errors,
    ...compareBounds(g.stats?.bboxMm, spec.expectedMm, spec.frontAxis),
    ...u.errors,
    ...compareBounds(info.usdz.bboxMm, spec.expectedMm, spec.frontAxis),
    ...info.usdz.arkitProblems.map((message) => ({ code: "ARKIT", message })),
  ];
  const result = {
    key: spec.key,
    productId: spec.productId,
    title: product.title,
    family: spec.family,
    placement: spec.placement,
    placementBasis: spec.placementBasis,
    catalogueDimensions: catalogue.sourceText,
    frontMm: job.frontMm,
    glb: { bytes: glb.length, sha256: sha(glb), ...g.stats },
    usdz: { bytes: usdz.length, sha256: sha(usdz), bboxMm: info.usdz.bboxMm },
    errors,
    missingReferences: spec.missingReferences,
    assumptions: spec.assumptions,
    blender: info.blender,
    seconds: Math.round((Date.now() - started) / 1000),
    fingerprint,
  };
  // Written last: an interrupted build is simply built again.
  await fs.writeFile(
    path.join(dir, "result.json"),
    JSON.stringify(result, null, 2),
  );
  return result;
};

const { photoBase, products } = await readJson(path.join(HERE, "specs.json"));
const results = [];
for (const spec of products.filter((p) => !only.length || only.includes(p.key))) {
  try {
    const result = await buildOne(spec, photoBase);
    results.push(result);
    console.log(
      `${result.errors.length ? "INVALID" : "ok"}${result.skipped ? " (unchanged)" : ""} ${spec.key} ${result.glb.triangles} tris, GLB ${Math.round(result.glb.bytes / 1024)} KB, USDZ ${Math.round(result.usdz.bytes / 1024)} KB, ${result.seconds}s`,
    );
    result.errors.forEach((e) => console.log(`   ${e.code}: ${e.message}`));
  } catch (error) {
    results.push({ key: spec.key, failed: String(error.message) });
    console.log(`FAILED ${spec.key}\n${error.message}`);
  }
}
await fs.mkdir(out, { recursive: true });
if (!only.length)
  await fs.writeFile(
    path.join(out, "report.json"),
    JSON.stringify(results, null, 2),
  );
process.exitCode = results.some((r) => r.failed || r.errors?.length) ? 1 : 0;
