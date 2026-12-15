// Pure planning for the catalogue many-to-many backfill (step C2). It takes
// lean documents and returns the report and the writes; it never touches the
// database, so it can be tested without one. src/scripts/catalog-m2m-migrate.js
// does the reading, writing, backup and rollback.
//
// Rules (the same ones the C1 resolver applies to new requests):
//   - The single field stays the primary and becomes the first list entry.
//   - Entries already in a list are kept, after the primary.
//   - A reference to a category, subcategory or product that does not exist
//     is reported and not copied.
//   - A subcategory whose parent is not among the document's categories
//     ("parent drift") is reported and not copied, because the C1 resolver
//     would reject that mapping on the next edit.

const idOf = (value) => {
  if (value === null || value === undefined || value === "") return null;
  // A populated reference holds its id in _id. An ObjectId also has an _id
  // getter that returns itself, so it is turned into a string directly.
  if (
    typeof value === "object" &&
    !value._bsontype &&
    value._id !== undefined &&
    value._id !== value
  )
    return idOf(value._id);
  return String(value);
};

const listOf = (value) =>
  Array.isArray(value) ? value.map(idOf).filter(Boolean) : [];

const unique = (ids) => [...new Set(ids)];

const sameList = (a, b) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

export const normaliseTitle = (title) =>
  String(title ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

const duplicatesOf = (docs) => {
  const groups = new Map();
  for (const doc of docs) {
    const key = normaliseTitle(doc.title);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id: idOf(doc._id), title: doc.title });
  }
  return [...groups.values()].filter((group) => group.length > 1);
};

// One list field: the primary first (when valid), then everything the list
// already holds. Invalid stored entries are reported, never silently dropped.
const planList = ({ primary, existing, isValid }) => {
  const invalid = existing.filter((id) => !isValid(id));
  const wanted = unique([
    ...(primary && isValid(primary) ? [primary] : []),
    ...existing,
  ]);
  return { wanted, invalid };
};

/**
 * @param {object} input
 * @param {Array} input.categories   lean { _id, title }
 * @param {Array} input.subCategories lean { _id, title, category }
 * @param {Array} input.products     lean { _id, title, category, subCategory, categories?, subCategories? }
 * @param {Array} input.blogs        lean { _id, title, status, category, subCategory, product, categories?, subCategories?, relatedProducts? }
 * @returns {{ report: object, writes: { products: Array, blogs: Array } }}
 *   Each write is { id, before: { field: list|undefined }, set: { field: list } }.
 *   `before` holds the stored value (undefined = field absent) so the script
 *   can guard the update and the rollback can restore it.
 */
export const planCatalogM2m = ({
  categories = [],
  subCategories = [],
  products = [],
  blogs = [],
}) => {
  const categoryIds = new Set(categories.map((c) => idOf(c._id)));
  const parentOf = new Map(
    subCategories.map((s) => [idOf(s._id), idOf(s.category)]),
  );
  const productIds = new Set(products.map((p) => idOf(p._id)));
  const titleOf = new Map(
    [...categories, ...subCategories].map((d) => [idOf(d._id), d.title]),
  );

  const report = {
    totals: {
      categories: categories.length,
      subCategories: subCategories.length,
      products: products.length,
      blogs: blogs.length,
    },
    orphans: [],
    parentDrift: [],
    duplicateTitles: {
      categories: duplicatesOf(categories),
      subCategories: duplicatesOf(subCategories),
      products: duplicatesOf(products),
    },
    subCategoriesWithMissingParent: subCategories
      .filter((s) => !categoryIds.has(idOf(s.category)))
      .map((s) => ({
        id: idOf(s._id),
        title: s.title,
        category: idOf(s.category),
      })),
    productsWithoutCategory: [],
    productsWithoutSubCategory: [],
    blogsWithoutCategory: [],
    changes: { products: 0, blogs: 0, unchanged: 0 },
  };
  const writes = { products: [], blogs: [] };

  const plan = (kind, doc) => {
    const id = idOf(doc._id);
    const label = { kind, id, title: doc.title };
    const primaryCategory = idOf(doc.category);
    const primarySub = idOf(doc.subCategory);

    if (primaryCategory && !categoryIds.has(primaryCategory))
      report.orphans.push({
        ...label,
        field: "category",
        ref: primaryCategory,
      });
    if (primarySub && !parentOf.has(primarySub))
      report.orphans.push({ ...label, field: "subCategory", ref: primarySub });

    const cats = planList({
      primary: primaryCategory,
      existing: listOf(doc.categories),
      isValid: (ref) => categoryIds.has(ref),
    });
    cats.invalid.forEach((ref) =>
      report.orphans.push({ ...label, field: "categories", ref }),
    );
    const selected = new Set(cats.wanted);

    const subs = planList({
      primary: primarySub,
      existing: listOf(doc.subCategories),
      isValid: (ref) => parentOf.has(ref) && selected.has(parentOf.get(ref)),
    });
    subs.invalid.forEach((ref) =>
      report.orphans.push({ ...label, field: "subCategories", ref }),
    );
    if (
      primarySub &&
      parentOf.has(primarySub) &&
      !selected.has(parentOf.get(primarySub))
    ) {
      report.parentDrift.push({
        ...label,
        subCategory: primarySub,
        subCategoryTitle: titleOf.get(primarySub),
        subCategoryParent: parentOf.get(primarySub),
        subCategoryParentTitle: titleOf.get(parentOf.get(primarySub)) ?? null,
        category: primaryCategory,
        categoryTitle: titleOf.get(primaryCategory) ?? null,
      });
    }

    const fields = { categories: cats.wanted, subCategories: subs.wanted };

    if (kind === "blog") {
      const primaryProduct = idOf(doc.product);
      if (primaryProduct && !productIds.has(primaryProduct))
        report.orphans.push({
          ...label,
          field: "product",
          ref: primaryProduct,
        });
      const related = planList({
        primary: primaryProduct,
        existing: listOf(doc.relatedProducts),
        isValid: (ref) => productIds.has(ref),
      });
      related.invalid.forEach((ref) =>
        report.orphans.push({ ...label, field: "relatedProducts", ref }),
      );
      fields.relatedProducts = related.wanted;
      if (!primaryCategory)
        report.blogsWithoutCategory.push({ ...label, status: doc.status });
    } else {
      if (!primaryCategory) report.productsWithoutCategory.push(label);
      if (!primarySub) report.productsWithoutSubCategory.push(label);
    }

    // Write a field only when the planned list differs from what is stored;
    // an empty plan never creates an empty list on a document without one.
    const before = {};
    const set = {};
    for (const [field, wanted] of Object.entries(fields)) {
      const stored = doc[field];
      const current = listOf(stored);
      if (!wanted.length && stored === undefined) continue;
      if (Array.isArray(stored) && sameList(current, wanted)) continue;
      before[field] = stored === undefined ? undefined : current;
      set[field] = wanted;
    }

    if (Object.keys(set).length) {
      writes[kind === "blog" ? "blogs" : "products"].push({ id, before, set });
      report.changes[kind === "blog" ? "blogs" : "products"] += 1;
    } else {
      report.changes.unchanged += 1;
    }
  };

  products.forEach((p) => plan("product", p));
  blogs.forEach((b) => plan("blog", b));
  return { report, writes };
};

// Indexes the new list queries use. Created by the script on --apply (never
// by the schema), so no production index is built without approval.
export const CATALOG_M2M_INDEXES = {
  products: [
    { key: { categories: 1 }, name: "m2m_categories" },
    { key: { subCategories: 1 }, name: "m2m_subCategories" },
  ],
  blogs: [
    { key: { categories: 1, status: 1 }, name: "m2m_categories_status" },
    { key: { subCategories: 1, status: 1 }, name: "m2m_subCategories_status" },
    {
      key: { relatedProducts: 1, status: 1 },
      name: "m2m_relatedProducts_status",
    },
  ],
};

// Splits a list into chunks for batched writes.
export const chunk = (list, size = 500) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};
