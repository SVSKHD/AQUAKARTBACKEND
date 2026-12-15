import mongoose from "mongoose";
import { cleanProductReference } from "./productReferences.js";

// A product can sit in several categories and subcategories.
//
//   categories / subCategories  the full lists (new)
//   category / subCategory      the primary entry = first of each list
//
// The single fields stay in sync on every write, so the storefront,
// checkout, coupons, feeds and MCP tools that read one category keep working.
// Products saved before this change have only the single fields; queries use
// productCategoryFilter / productSubCategoryFilter to match either, so no
// migration is needed.

export const MAX_PRODUCT_CATEGORIES = 25;

const LIST_KEYS = {
  categories: ["categories", "category_ids", "categoryIds"],
  relatedProducts: [
    "relatedProducts",
    "related_product_ids",
    "relatedProductIds",
  ],
  subCategories: [
    "subCategories",
    "subcategory_ids",
    "sub_category_ids",
    "subCategoryIds",
  ],
};
const SINGLE_KEYS = {
  categories: ["category", "category_id"],
  relatedProducts: ["product", "product_id"],
  subCategories: ["subCategory", "subcategory_id", "sub_category_id"],
};
export const TAXONOMY_BODY_KEYS = [
  ...LIST_KEYS.categories,
  ...LIST_KEYS.subCategories,
  ...SINGLE_KEYS.categories,
  ...SINGLE_KEYS.subCategories,
];

const firstDefined = (body, keys) => {
  for (const key of keys) if (body?.[key] !== undefined) return body[key];
  return undefined;
};

/**
 * Reads an id list from JSON (array), multipart (JSON string or
 * comma-separated) or populated documents. undefined = not sent;
 * null / "" = clear. Order is kept, duplicates dropped.
 */
export const parseIdList = (value) => {
  if (value === undefined) return undefined;
  if (value === null || value === "") return [];
  let list = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("[")) {
      try {
        list = JSON.parse(text);
      } catch {
        return [text]; // fails ObjectId validation with a clear message
      }
    } else {
      list = text.split(",");
    }
  }
  if (!Array.isArray(list)) list = [list];
  const ids = [];
  for (const item of list) {
    const id = cleanProductReference(item);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
};

const idString = (value) => cleanProductReference(value) || "";

/** The stored lists of a product, falling back to the single fields. */
export const currentTaxonomy = (product) => {
  const read = (list, single) => {
    const ids = (Array.isArray(list) ? list : []).map(idString).filter(Boolean);
    const primary = idString(single);
    if (primary && !ids.includes(primary)) ids.unshift(primary);
    return ids;
  };
  return {
    categories: read(product?.categories, product?.category),
    subCategories: read(product?.subCategories, product?.subCategory),
    relatedProducts: read(product?.relatedProducts, product?.product),
  };
};

const resolveAxis = (body, axis, current) => {
  const list = parseIdList(firstDefined(body, LIST_KEYS[axis]));
  const singleRaw = firstDefined(body, SINGLE_KEYS[axis]);
  const single =
    singleRaw === undefined ? undefined : cleanProductReference(singleRaw);

  if (list !== undefined) {
    // Full list sent (CRM). A primary that is also sent goes first.
    if (single && list.length)
      return [single, ...list.filter((id) => id !== single)];
    return list;
  }
  if (single !== undefined) {
    // Only the single field (older CRM tabs, other clients): it replaces the
    // primary and keeps the extra entries; an empty value clears all.
    if (!single) return [];
    const oldPrimary = current[0];
    return [
      single,
      ...current.filter((id) => id !== single && id !== oldPrimary),
    ];
  }
  return undefined; // not sent: unchanged
};

/**
 * Works out the taxonomy a write ends with.
 * Returns { set, categories, subCategories }: `set` holds only the fields to
 * write (empty when the request did not touch the taxonomy); the lists are
 * the final values to validate.
 */
export const resolveProductTaxonomy = (body, product = null) => {
  const current = currentTaxonomy(product);
  const categories = resolveAxis(body, "categories", current.categories);
  const subCategories = resolveAxis(
    body,
    "subCategories",
    current.subCategories,
  );
  const set = {};
  if (categories !== undefined) {
    set.categories = categories;
    set.category = categories[0] || null;
  }
  if (subCategories !== undefined) {
    set.subCategories = subCategories;
    set.subCategory = subCategories[0] || null;
  }
  return {
    set,
    categories: categories ?? current.categories,
    subCategories: subCategories ?? current.subCategories,
  };
};

/**
 * The same rules for a blog, plus its products: `product` is the primary
 * and always the first of `relatedProducts`. Used by the REST blog
 * controller and the MCP store, so the CRM, MCP tools and blog automation
 * all keep the lists in step with the single fields.
 */
export const resolveBlogTaxonomy = (body, blog = null) => {
  const { set, categories, subCategories } = resolveProductTaxonomy(body, blog);
  const current = currentTaxonomy(blog);
  const relatedProducts = resolveAxis(
    body,
    "relatedProducts",
    current.relatedProducts,
  );
  if (relatedProducts !== undefined) {
    set.relatedProducts = relatedProducts;
    set.product = relatedProducts[0] || null;
  }
  return {
    set,
    categories,
    subCategories,
    relatedProducts: relatedProducts ?? current.relatedProducts,
  };
};

/** True when a write body touches a blog's taxonomy or products. */
export const touchesBlogTaxonomy = (body) =>
  [
    ...LIST_KEYS.categories,
    ...LIST_KEYS.subCategories,
    ...LIST_KEYS.relatedProducts,
    ...SINGLE_KEYS.categories,
    ...SINGLE_KEYS.subCategories,
    ...SINGLE_KEYS.relatedProducts,
  ].some((key) => body?.[key] !== undefined);

/** Every body key resolveBlogTaxonomy reads (stripped from raw payloads). */
export const BLOG_TAXONOMY_BODY_KEYS = [
  ...TAXONOMY_BODY_KEYS,
  ...LIST_KEYS.relatedProducts,
  ...SINGLE_KEYS.relatedProducts,
];

/** Shape errors that need no database lookup ({} when fine). */
export const taxonomyShapeErrors = ({ categories, subCategories }) => {
  const errors = {};
  const isId = (id) => mongoose.Types.ObjectId.isValid(id);
  if (categories.some((id) => !isId(id)))
    errors.category = "Invalid category id";
  if (subCategories.some((id) => !isId(id)))
    errors.subCategory = "Invalid subCategory id";
  if (categories.length > MAX_PRODUCT_CATEGORIES)
    errors.category = `A product can have at most ${MAX_PRODUCT_CATEGORIES} categories`;
  if (subCategories.length > MAX_PRODUCT_CATEGORIES)
    errors.subCategory = `A product can have at most ${MAX_PRODUCT_CATEGORIES} subcategories`;
  return errors;
};

/**
 * Checks the referenced records exist and that every subcategory belongs to
 * one of the selected categories. Lookups are injected (tests mock them):
 *   findCategories(ids)    -> [{ _id }]
 *   findSubCategories(ids) -> [{ _id, title, category }]
 */
export const validateTaxonomyReferences = async (
  { categories, subCategories },
  { findCategories, findSubCategories },
) => {
  const errors = taxonomyShapeErrors({ categories, subCategories });
  if (Object.keys(errors).length) return errors;

  if (categories.length) {
    const found = new Set(
      (await findCategories(categories)).map((row) => idString(row._id)),
    );
    if (categories.some((id) => !found.has(id)))
      errors.category = "Category not found";
  }
  if (subCategories.length) {
    if (!categories.length) {
      errors.category = "Category is required when subcategory is selected";
      return errors;
    }
    const rows = await findSubCategories(subCategories);
    const byId = new Map(rows.map((row) => [idString(row._id), row]));
    const missing = subCategories.filter((id) => !byId.has(id));
    if (missing.length) {
      errors.subCategory = "Subcategory not found";
    } else {
      const selected = new Set(categories);
      const stray = subCategories
        .map((id) => byId.get(id))
        .filter((row) => !selected.has(idString(row.category)));
      if (stray.length) {
        errors.subCategory =
          stray.length === 1
            ? `Subcategory ${stray[0].title ? `"${stray[0].title}" ` : ""}does not belong to a selected category`
            : "Some subcategories do not belong to a selected category";
      }
    }
  }
  return errors;
};

const asObjectId = (id) =>
  mongoose.Types.ObjectId.isValid(id)
    ? new mongoose.Types.ObjectId(String(id))
    : id;

/** Products in a category (primary or additional). */
export const productCategoryFilter = (id) => ({
  $or: [{ category: asObjectId(id) }, { categories: asObjectId(id) }],
});

/** Products in a subcategory (primary or additional). */
export const productSubCategoryFilter = (id) => ({
  $or: [{ subCategory: asObjectId(id) }, { subCategories: asObjectId(id) }],
});

/** Products sharing any of these categories (related products). */
export const productAnyCategoryFilter = (ids) => {
  const list = ids.map(asObjectId);
  return { $or: [{ category: { $in: list } }, { categories: { $in: list } }] };
};

/**
 * Aggregation stages that count products per id across the single field
 * and the list (each product counted once per id).
 */
export const countPerTaxonomyStages = (single, list) => [
  {
    $project: {
      ids: {
        $setUnion: [
          { $ifNull: [`$${list}`, []] },
          { $cond: [{ $ifNull: [`$${single}`, false] }, [`$${single}`], []] },
        ],
      },
    },
  },
  { $unwind: "$ids" },
  { $group: { _id: "$ids", n: { $sum: 1 } } },
];

/** Blogs in a category (primary or additional). */
export const blogCategoryFilter = (id) => ({
  $or: [{ category: asObjectId(id) }, { categories: asObjectId(id) }],
});

/** Blogs in a subcategory (primary or additional). */
export const blogSubCategoryFilter = (id) => ({
  $or: [{ subCategory: asObjectId(id) }, { subCategories: asObjectId(id) }],
});

/** Blogs about a product (primary or related). */
export const blogProductFilter = (id) => ({
  $or: [{ product: asObjectId(id) }, { relatedProducts: asObjectId(id) }],
});

/**
 * After a product is deleted: drop it from every blog's relatedProducts and
 * make the next related product the primary (or none). `Blog` is injected so
 * this file stays free of model imports.
 */
export const unlinkProductFromBlogs = async (Blog, productId) => {
  const id = asObjectId(productId);
  await Blog.updateMany(
    { relatedProducts: id },
    { $pull: { relatedProducts: id } },
  );
  await Blog.updateMany(
    { product: id },
    [
      {
        $set: {
          product: {
            $ifNull: [
              { $arrayElemAt: [{ $ifNull: ["$relatedProducts", []] }, 0] },
              null,
            ],
          },
        },
      },
    ],
    // Mongoose 9 refuses an update pipeline unless this is set.
    { updatePipeline: true },
  );
};
