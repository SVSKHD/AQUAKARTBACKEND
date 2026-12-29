// Read-only storefront endpoints that return everything one product or
// collection page needs in a single call (Storefront V3, step C3):
//   GET /v1/storefront/product/:slug
//   GET /v1/storefront/collection/:type/:title   (type: category|subcategory)
// Public and anonymous: no dealer price, no reviews list, no draft blogs.
import mongoose from "mongoose";
import AquaProduct from "../models/product.js";
import AquaCategory from "../models/category.js";
import AquaSubCategory from "../models/sub-category.js";
import AquaBlog from "../models/blog.js";
import { publicProduct } from "../utils/publicProduct.js";
import {
  blogCategoryFilter,
  blogProductFilter,
  blogSubCategoryFilter,
  productCategoryFilter,
  productSubCategoryFilter,
} from "../utils/productTaxonomy.js";
import {
  orderCollectionProducts,
  pickComplementaryProducts,
  rankCollectionGuides,
  rankProductGuides,
  rankRelatedProducts,
  taxonomyIds,
} from "../services/catalogRelevance.js";

const { ObjectId } = mongoose.Types;
const isObjectId = (value) =>
  ObjectId.isValid(value) && /^[a-f\d]{24}$/i.test(String(value));
const toIds = (ids) => ids.filter(isObjectId).map((id) => new ObjectId(id));

// The same as the recent-purchases feed: short browser cache, longer CDN.
const CACHE = "public, max-age=60, s-maxage=300";
// How many candidates are read before ranking (ranking keeps far fewer).
const CANDIDATE_LIMIT = 200;

const TAXONOMY_FIELDS = "_id title slug";
const TAXONOMY_POPULATE = [
  { path: "category", select: TAXONOMY_FIELDS },
  { path: "subCategory", select: `${TAXONOMY_FIELDS} category` },
  { path: "categories", select: TAXONOMY_FIELDS },
  { path: "subCategories", select: `${TAXONOMY_FIELDS} category` },
];

// Fields a product page or card never needs in public: the reviews list
// (served by GET /v1/product/review/:id), the author and internal markers.
const HIDDEN_PRODUCT_FIELDS = ["reviews", "user", "mcpOperation", "__v"];
const productView = (product) => {
  const plain = publicProduct(product);
  if (!plain) return plain;
  HIDDEN_PRODUCT_FIELDS.forEach((field) => delete plain[field]);
  return plain;
};

// Card fields only: the article body is not sent.
const GUIDE_FIELDS =
  "_id slug title shortDescription summary keyHighlights keywords tags titleImages titleImageAlt category subCategory product categories subCategories relatedProducts status createdAt updatedAt publishedAt";
const READ_WORDS_PER_MINUTE = 200;
const wordsOf = (html) =>
  String(html || "")
    .replace(/<[^>]*>/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;
// Reading time needs the body, so it is counted here and only the number is
// sent; the guide card list stays small.
const withReadingMinutes = async (blogs) => {
  if (!blogs.length) return blogs;
  const bodies = await AquaBlog.find({ _id: { $in: blogs.map((b) => b._id) } })
    .select("description")
    .lean();
  const words = new Map(
    bodies.map((b) => [String(b._id), wordsOf(b.description)]),
  );
  return blogs.map((blog) => {
    const card = { ...blog };
    delete card.status;
    return {
      ...card,
      readingMinutes: Math.max(
        2,
        Math.ceil((words.get(String(blog._id)) || 0) / READ_WORDS_PER_MINUTE),
      ),
    };
  });
};

const publishedBlogs = (or) =>
  AquaBlog.find({ status: { $ne: "draft" }, $or: or })
    .select(GUIDE_FIELDS)
    .sort({ createdAt: -1 })
    .limit(CANDIDATE_LIMIT)
    .lean();

const reviewSummary = (product) => ({
  average: Number(product.ratings) || 0,
  count:
    Number(product.numberOfReviews) ||
    (Array.isArray(product.reviews) ? product.reviews.length : 0),
});

const notFound = (res, message) =>
  res
    .status(404)
    .set("Cache-Control", "no-store")
    .json({ success: false, message });

const findProduct = async (slug) => {
  const value = String(slug || "").trim();
  if (!value) return null;
  const query = (filter) =>
    AquaProduct.findOne(filter, "+arModel").populate(TAXONOMY_POPULATE).lean();
  return (
    (await query({ slug: value })) ||
    (await query({ seoSlug: value })) ||
    (isObjectId(value) ? await query({ _id: new ObjectId(value) }) : null)
  );
};

const getProductPage = async (req, res) => {
  try {
    const product = await findProduct(req.params.slug);
    if (!product) return notFound(res, "Product not found");

    const id = String(product._id);
    const categoryIds = taxonomyIds(product, "category", "categories");
    const subCategoryIds = taxonomyIds(product, "subCategory", "subCategories");
    const manual = taxonomyIds(product, "", "relatedProducts");
    const complementaryIds = taxonomyIds(product, "", "complementaryProducts");

    const relatedOr = [
      manual.length && { _id: { $in: toIds(manual) } },
      subCategoryIds.length && { subCategory: { $in: toIds(subCategoryIds) } },
      subCategoryIds.length && {
        subCategories: { $in: toIds(subCategoryIds) },
      },
      categoryIds.length && { category: { $in: toIds(categoryIds) } },
      categoryIds.length && { categories: { $in: toIds(categoryIds) } },
    ].filter(Boolean);

    const guideOr = [
      blogProductFilter(id),
      product.blog && { _id: product.blog?._id || product.blog },
      subCategoryIds.length && {
        subCategory: { $in: toIds(subCategoryIds) },
      },
      subCategoryIds.length && {
        subCategories: { $in: toIds(subCategoryIds) },
      },
      categoryIds.length && { category: { $in: toIds(categoryIds) } },
      categoryIds.length && { categories: { $in: toIds(categoryIds) } },
    ].filter(Boolean);

    const [candidates, complementary, blogs] = await Promise.all([
      relatedOr.length
        ? AquaProduct.find({ _id: { $ne: product._id }, $or: relatedOr })
            .limit(CANDIDATE_LIMIT)
            .lean()
        : [],
      complementaryIds.length
        ? AquaProduct.find({ _id: { $in: toIds(complementaryIds) } }).lean()
        : [],
      publishedBlogs(guideOr),
    ]);

    const guides = await withReadingMinutes(rankProductGuides(product, blogs));
    res.set("Cache-Control", CACHE);
    return res.status(200).json({
      success: true,
      data: {
        product: productView(product),
        collections: {
          categories: product.categories?.length
            ? product.categories
            : [product.category].filter(Boolean),
          subCategories: product.subCategories?.length
            ? product.subCategories
            : [product.subCategory].filter(Boolean),
        },
        related: rankRelatedProducts(product, candidates).map(productView),
        complementary: pickComplementaryProducts(product, complementary).map(
          productView,
        ),
        guides,
        reviews: reviewSummary(product),
      },
    });
  } catch (error) {
    console.error("storefront product page failed", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not load the product" });
  }
};

const COLLECTIONS = {
  category: AquaCategory,
  subcategory: AquaSubCategory,
};

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Same lookup the live pages use (exact title), then a case-insensitive
// title, then the stored slug, then the id.
const findCollection = async (Model, title, populate) => {
  const value = String(title || "").trim();
  if (!value) return null;
  const query = (filter) => {
    const q = Model.findOne(filter);
    if (populate) q.populate(populate);
    return q.lean();
  };
  return (
    (await query({ title: value })) ||
    (await query({
      title: { $regex: `^${escapeRegex(value)}$`, $options: "i" },
    })) ||
    (await query({ slug: value.toLowerCase() })) ||
    (isObjectId(value) ? await query({ _id: new ObjectId(value) }) : null)
  );
};

const NAV_FIELDS = "_id title slug photos category displayOrder";
const byDisplayOrder = (a, b) =>
  (a.displayOrder ?? Number.MAX_SAFE_INTEGER) -
    (b.displayOrder ?? Number.MAX_SAFE_INTEGER) ||
  String(a.title).localeCompare(String(b.title));

const getCollectionPage = async (req, res) => {
  try {
    const type = String(req.params.type || "").toLowerCase();
    const Model = COLLECTIONS[type];
    if (!Model)
      return res.status(400).json({
        success: false,
        message: "type must be category or subcategory",
      });

    const collection = await findCollection(
      Model,
      decodeURIComponent(req.params.title || ""),
      type === "subcategory"
        ? { path: "category", select: TAXONOMY_FIELDS }
        : null,
    );
    if (!collection)
      return notFound(
        res,
        `${type === "category" ? "Category" : "Subcategory"} not found`,
      );

    const id = String(collection._id);
    const parent =
      type === "subcategory" && collection.category?._id
        ? collection.category
        : null;

    const guideOr = [
      type === "category" ? blogCategoryFilter(id) : blogSubCategoryFilter(id),
      parent && blogCategoryFilter(String(parent._id)),
      collection.featuredBlogs?.length && {
        _id: { $in: toIds(taxonomyIds(collection, "", "featuredBlogs")) },
      },
    ].filter(Boolean);

    const [products, subCategories, blogs] = await Promise.all([
      AquaProduct.find(
        type === "category"
          ? productCategoryFilter(id)
          : productSubCategoryFilter(id),
      )
        .populate(TAXONOMY_POPULATE)
        .lean(),
      // A category lists its subcategories; a subcategory lists its
      // siblings (itself included) for the collection navigation.
      type === "category" || parent
        ? AquaSubCategory.find({
            category: type === "category" ? collection._id : parent._id,
          })
            .select(NAV_FIELDS)
            .lean()
        : [],
      publishedBlogs(guideOr),
    ]);

    const guides = await withReadingMinutes(
      rankCollectionGuides(
        { type, collection, parentId: parent?._id || "" },
        blogs,
      ),
    );
    const view = { ...collection };
    delete view.__v;
    res.set("Cache-Control", CACHE);
    return res.status(200).json({
      success: true,
      data: {
        type,
        collection: view,
        parent,
        subCategories: subCategories.sort(byDisplayOrder),
        products: orderCollectionProducts(collection, products).map(
          productView,
        ),
        guides,
      },
    });
  } catch (error) {
    console.error("storefront collection page failed", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not load the collection" });
  }
};

export default { getProductPage, getCollectionPage };
