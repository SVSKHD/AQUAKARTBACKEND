// Catalogue many-to-many, step C2: fills the new lists from the single fields.
// Dry run by default: reads only and prints the report. Run inside the backend
// container after the C1 deploy, and --apply only with the administrator's
// approval of the dry-run report:
//
//   docker exec aquakartbackend_container npm run catalog:m2m-migrate
//   docker exec aquakartbackend_container npm run catalog:m2m-migrate -- --apply
//   docker exec aquakartbackend_container npm run catalog:m2m-migrate -- --rollback backups/<file>.jsonl
//   docker exec aquakartbackend_container npm run catalog:m2m-migrate -- --rollback backups/<file>.jsonl --apply
//
// What --apply does (rules in src/scripts/lib/catalogM2mPlan.js):
//   1. Writes a JSONL backup of every document it will change (stored value
//      before, value after) to backups/ (CATALOG_M2M_BACKUP_DIR overrides).
//      The container filesystem is replaced on the next deploy: copy it out
//      with docker cp if a rollback may be needed later.
//   2. Products: categories[] / subCategories[] get the primary first, then
//      what they already hold. Blogs: the same plus relatedProducts[] from
//      product. Missing references and parent drift are reported, not copied.
//   3. Writes go through the driver in batches of 500, so updatedAt and
//      other hooks are untouched. Each update only applies if the document
//      still holds what was read; anything edited meanwhile is skipped and
//      counted.
//   4. Creates the list indexes that are missing (names start with m2m_).
// Nothing is deleted, and the single fields are never changed.
//
// --rollback <file> restores each list to its backed-up value (removing it
// where it did not exist) if it still holds what --apply wrote, and drops the
// indexes that run created. It is also a dry run unless --apply is given.
import "../../config.js";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import {
  CATALOG_M2M_INDEXES,
  chunk,
  planCatalogM2m,
} from "./lib/catalogM2mPlan.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const rollbackIndex = args.indexOf("--rollback");
const rollbackFile = rollbackIndex >= 0 ? args[rollbackIndex + 1] : null;
if (rollbackIndex >= 0 && !rollbackFile)
  throw new Error("--rollback needs the backup file path.");
if (!process.env.DB_URL) throw new Error("DB_URL is required.");

const { ObjectId } = mongoose.Types;
const toId = (value) =>
  ObjectId.isValid(value) && String(new ObjectId(value)) === value
    ? new ObjectId(value)
    : value;
const toIds = (list) => list.map(toId);

// Filter that matches only if the field still holds `value` exactly
// (undefined = the field does not exist).
const guardFor = (field, value) =>
  value === undefined
    ? { [field]: { $exists: false } }
    : { [field]: toIds(value) };

const out = (label, value) =>
  console.log(`${label}: ${JSON.stringify(value, null, 2)}`);

const missingIndexes = async (collection, wanted) => {
  const existing = await collection.indexes();
  const names = new Set(existing.map((index) => index.name));
  const keys = new Set(existing.map((index) => JSON.stringify(index.key)));
  return wanted.filter(
    (index) => !names.has(index.name) && !keys.has(JSON.stringify(index.key)),
  );
};

// Importing the models must not build their schema indexes or create
// collections: a dry run only reads, and --apply builds only the m2m_ indexes.
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);
await mongoose.connect(process.env.DB_URL);
try {
  const [
    { default: AquaCategory },
    { default: AquaSubCategory },
    { default: AquaProduct },
    { default: AquaBlog },
  ] = await Promise.all([
    import("../models/category.js"),
    import("../models/sub-category.js"),
    import("../models/product.js"),
    import("../models/blog.js"),
  ]);
  const collections = {
    products: AquaProduct.collection,
    blogs: AquaBlog.collection,
  };

  if (rollbackFile) {
    const lines = fs
      .readFileSync(rollbackFile, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const docs = lines.filter((line) => line.type === "doc");
    const created = lines
      .filter((line) => line.type === "indexes")
      .flatMap((line) => line.created || []);
    const report = {
      mode: apply ? "rollback-apply" : "rollback-dry-run",
      file: rollbackFile,
      documents: docs.length,
      indexesToDrop: created,
    };
    if (apply) {
      report.restored = 0;
      report.skippedChangedSinceApply = [];
      for (const doc of docs) {
        const filter = { _id: toId(doc.id) };
        const $set = {};
        const $unset = {};
        for (const [field, after] of Object.entries(doc.set)) {
          Object.assign(filter, guardFor(field, after));
          if (doc.before[field] === undefined) $unset[field] = "";
          else $set[field] = toIds(doc.before[field]);
        }
        const update = {};
        if (Object.keys($set).length) update.$set = $set;
        if (Object.keys($unset).length) update.$unset = $unset;
        const result = await collections[doc.collection].updateOne(
          filter,
          update,
        );
        if (result.matchedCount) report.restored += 1;
        else
          report.skippedChangedSinceApply.push({
            collection: doc.collection,
            id: doc.id,
          });
      }
      report.indexesDropped = [];
      for (const { collection, name } of created) {
        await collections[collection].dropIndex(name).catch((error) => {
          if (error?.codeName !== "IndexNotFound") throw error;
        });
        report.indexesDropped.push({ collection, name });
      }
    }
    out("Catalogue many-to-many rollback", report);
    if (!apply)
      console.log("\nDry run: nothing changed. Add --apply to roll back.");
  } else {
    const [categories, subCategories, products, blogs] = await Promise.all([
      AquaCategory.collection.find({}, { projection: { title: 1 } }).toArray(),
      AquaSubCategory.collection
        .find({}, { projection: { title: 1, category: 1 } })
        .toArray(),
      AquaProduct.collection
        .find(
          {},
          {
            projection: {
              title: 1,
              category: 1,
              subCategory: 1,
              categories: 1,
              subCategories: 1,
            },
          },
        )
        .toArray(),
      AquaBlog.collection
        .find(
          {},
          {
            projection: {
              title: 1,
              status: 1,
              category: 1,
              subCategory: 1,
              product: 1,
              categories: 1,
              subCategories: 1,
              relatedProducts: 1,
            },
          },
        )
        .toArray(),
    ]);

    const { report, writes } = planCatalogM2m({
      categories,
      subCategories,
      products,
      blogs,
    });
    report.mode = apply ? "apply" : "dry-run";
    report.at = new Date();
    report.indexesMissing = {
      products: (
        await missingIndexes(collections.products, CATALOG_M2M_INDEXES.products)
      ).map((index) => index.name),
      blogs: (
        await missingIndexes(collections.blogs, CATALOG_M2M_INDEXES.blogs)
      ).map((index) => index.name),
    };

    if (apply) {
      const dir = path.resolve(process.env.CATALOG_M2M_BACKUP_DIR || "backups");
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupFile = path.join(dir, `catalog-m2m-${stamp}.jsonl`);
      const backupLines = Object.entries(writes).flatMap(([collection, list]) =>
        list.map((write) =>
          JSON.stringify({ type: "doc", collection, ...write }),
        ),
      );
      fs.writeFileSync(
        backupFile,
        backupLines.join("\n") + (backupLines.length ? "\n" : ""),
      );
      report.backupFile = backupFile;

      report.written = { products: 0, blogs: 0 };
      report.skippedChangedSinceRead = [];
      for (const [collection, list] of Object.entries(writes)) {
        for (const batch of chunk(list, 500)) {
          const result = await collections[collection].bulkWrite(
            batch.map(({ id, before, set }) => ({
              updateOne: {
                filter: Object.assign(
                  { _id: toId(id) },
                  ...Object.keys(set).map((field) =>
                    guardFor(field, before[field]),
                  ),
                ),
                update: {
                  $set: Object.fromEntries(
                    Object.entries(set).map(([field, ids]) => [
                      field,
                      toIds(ids),
                    ]),
                  ),
                },
              },
            })),
            { ordered: false },
          );
          report.written[collection] += result.matchedCount;
          // A batch that matched fewer than it sent had documents edited
          // since they were read; find which ones so they can be re-run.
          if (result.matchedCount < batch.length) {
            for (const { id, set } of batch) {
              const doc = await collections[collection].findOne(
                { _id: toId(id) },
                {
                  projection: Object.fromEntries(
                    Object.keys(set).map((f) => [f, 1]),
                  ),
                },
              );
              const matches = Object.entries(set).every(
                ([field, ids]) =>
                  JSON.stringify((doc?.[field] || []).map(String)) ===
                  JSON.stringify(ids),
              );
              if (!matches)
                report.skippedChangedSinceRead.push({ collection, id });
            }
          }
        }
      }

      const created = [];
      for (const [collection, wanted] of Object.entries(CATALOG_M2M_INDEXES)) {
        for (const index of await missingIndexes(
          collections[collection],
          wanted,
        )) {
          await collections[collection].createIndex(index.key, {
            name: index.name,
          });
          created.push({ collection, name: index.name });
        }
      }
      fs.appendFileSync(
        backupFile,
        JSON.stringify({ type: "indexes", created }) + "\n",
      );
      report.indexesCreated = created;
    } else {
      report.planned = {
        products: writes.products.length,
        blogs: writes.blogs.length,
      };
    }

    out("Catalogue many-to-many migration", report);
    if (!apply)
      console.log("\nDry run: nothing changed. Add --apply to apply.");
  }
} finally {
  await mongoose.disconnect();
}
process.exit(0);
