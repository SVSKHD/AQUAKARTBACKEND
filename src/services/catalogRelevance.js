// One place that decides what a product or collection page shows next to it:
// related and goes-with products, and guides (published blogs). Pure ranking
// over documents the caller loaded, so it is tested without a database.
//
// Priority (Storefront V3 brief, section 13):
//   1. Explicit manual links (staff-set related products, featured items).
//   2. Direct product-blog links (blog.product / blog.relatedProducts /
//      product.blog).
//   3. Shared subcategory.
//   4. Shared category.
//   5. Approved AI recommendations: none are stored yet (C4); nothing here
//      ever ranks an unapproved suggestion.
// Results are de-duplicated by id, never include the current item, never
// include drafts, and are never padded with unrelated items: an empty list
// means "nothing relevant", and the page shows its empty state.

export const LIMITS = { related: 8, complementary: 6, guides: 6 };

const idOf = (value) => {
  if (value === null || value === undefined || value === "") return "";
  if (
    typeof value === "object" &&
    !value._bsontype &&
    value._id !== undefined &&
    value._id !== value
  )
    return idOf(value._id);
  return String(value);
};

const idsOf = (list) =>
  (Array.isArray(list) ? list : []).map(idOf).filter(Boolean);

/** Single field plus list, primary first, de-duplicated. */
export const taxonomyIds = (doc, single, list) => [
  ...new Set([idOf(doc?.[single]), ...idsOf(doc?.[list])].filter(Boolean)),
];

const overlaps = (ids, set) => ids.some((id) => set.has(id));

export const isPublishedBlog = (blog) =>
  Boolean(blog) && (blog.status === undefined || blog.status === "published");

const timeOf = (doc) =>
  new Date(doc?.publishedAt || doc?.createdAt || 0).getTime() || 0;

const inStock = (product) => Number(product?.stock) > 0;

// Sort by tier (high first) then the given tie-break; keeps input order for
// equal entries.
const ranked = (entries, tieBreak) =>
  entries
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => b.tier - a.tier || tieBreak(a, b) || a.index - b.index);

/**
 * Related products for a product page.
 * Tiers: 4 manual relatedProducts (in staff order), 3 shared subcategory,
 * 2 shared category. Complementary items are left out (they have their own
 * section); in-stock items come first within a tier.
 */
export const rankRelatedProducts = (
  product,
  candidates,
  limit = LIMITS.related,
) => {
  const self = idOf(product?._id);
  const manual = idsOf(product?.relatedProducts);
  const complementary = new Set(idsOf(product?.complementaryProducts));
  const subs = new Set(taxonomyIds(product, "subCategory", "subCategories"));
  const cats = new Set(taxonomyIds(product, "category", "categories"));

  const seen = new Set([self]);
  const entries = [];
  for (const candidate of candidates || []) {
    const id = idOf(candidate?._id);
    if (!id || seen.has(id) || complementary.has(id)) continue;
    seen.add(id);
    let tier = 0;
    let order = 0;
    if (manual.includes(id)) {
      tier = 4;
      order = manual.indexOf(id);
    } else if (
      overlaps(taxonomyIds(candidate, "subCategory", "subCategories"), subs)
    )
      tier = 3;
    else if (overlaps(taxonomyIds(candidate, "category", "categories"), cats))
      tier = 2;
    if (tier) entries.push({ doc: candidate, tier, order });
  }
  return ranked(
    entries,
    (a, b) =>
      (a.tier === 4 ? a.order - b.order : 0) ||
      Number(inStock(b.doc)) - Number(inStock(a.doc)),
  )
    .slice(0, limit)
    .map((entry) => entry.doc);
};

/** Goes-with products: staff-set only, in staff order, never inferred. */
export const pickComplementaryProducts = (
  product,
  candidates,
  limit = LIMITS.complementary,
) => {
  const self = idOf(product?._id);
  const byId = new Map(
    (candidates || []).map((candidate) => [idOf(candidate?._id), candidate]),
  );
  return [...new Set(idsOf(product?.complementaryProducts))]
    .filter((id) => id !== self && byId.has(id))
    .slice(0, limit)
    .map((id) => byId.get(id));
};

const rankGuides = (blogs, scoreOf, limit) => {
  const seen = new Set();
  const entries = [];
  for (const blog of blogs || []) {
    const id = idOf(blog?._id);
    if (!id || seen.has(id) || !isPublishedBlog(blog)) continue;
    seen.add(id);
    const score = scoreOf(blog);
    const { tier, order = 0 } =
      typeof score === "object" ? score : { tier: score };
    if (tier) entries.push({ doc: blog, tier, order });
  }
  return ranked(
    entries,
    (a, b) =>
      (a.tier === 5 ? a.order - b.order : 0) || timeOf(b.doc) - timeOf(a.doc),
  )
    .slice(0, limit)
    .map((entry) => entry.doc);
};

/**
 * Guides for a product page. Tiers: 4 direct link (product.blog, or the blog
 * names the product as its product / in relatedProducts), 3 shared
 * subcategory, 2 shared category. Newest first within a tier.
 */
export const rankProductGuides = (product, blogs, limit = LIMITS.guides) => {
  const self = idOf(product?._id);
  const legacyBlog = idOf(product?.blog);
  const subs = new Set(taxonomyIds(product, "subCategory", "subCategories"));
  const cats = new Set(taxonomyIds(product, "category", "categories"));
  return rankGuides(
    blogs,
    (blog) => {
      if (
        (legacyBlog && idOf(blog._id) === legacyBlog) ||
        taxonomyIds(blog, "product", "relatedProducts").includes(self)
      )
        return 4;
      if (overlaps(taxonomyIds(blog, "subCategory", "subCategories"), subs))
        return 3;
      if (overlaps(taxonomyIds(blog, "category", "categories"), cats)) return 2;
      return 0;
    },
    limit,
  );
};

/**
 * Guides for a category or subcategory page. Tiers: 5 featured by staff (in
 * staff order), 3 tagged with this subcategory, 2 tagged with this category
 * (for a subcategory: 1 tagged with its parent category only).
 */
export const rankCollectionGuides = (
  { type, collection, parentId = "" },
  blogs,
  limit = LIMITS.guides,
) => {
  const id = idOf(collection?._id);
  const featured = idsOf(collection?.featuredBlogs);
  const parent = idOf(parentId);
  return rankGuides(
    blogs,
    (blog) => {
      const blogId = idOf(blog._id);
      if (featured.includes(blogId))
        return { tier: 5, order: featured.indexOf(blogId) };
      const blogCats = taxonomyIds(blog, "category", "categories");
      if (type === "category") return blogCats.includes(id) ? 2 : 0;
      if (taxonomyIds(blog, "subCategory", "subCategories").includes(id))
        return 3;
      return parent && blogCats.includes(parent) ? 1 : 0;
    },
    limit,
  );
};

/**
 * Products for a collection page: staff-featured first (in staff order),
 * then the rest with in-stock items first; nothing outside the collection.
 */
export const orderCollectionProducts = (collection, products) => {
  const featured = idsOf(collection?.featuredProducts);
  const seen = new Set();
  const entries = [];
  for (const product of products || []) {
    const id = idOf(product?._id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const order = featured.indexOf(id);
    entries.push({ doc: product, tier: order >= 0 ? 1 : 0, order });
  }
  return ranked(
    entries,
    (a, b) =>
      (a.tier === 1 ? a.order - b.order : 0) ||
      Number(inStock(b.doc)) - Number(inStock(a.doc)),
  ).map((entry) => entry.doc);
};
