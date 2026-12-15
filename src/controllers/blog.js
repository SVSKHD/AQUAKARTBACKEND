import cloudinary from "cloudinary";
import AquaBlog from "../models/blog.js";
import AquaProduct from "../models/product.js";
import AquaCategory from "../models/category.js";
import AquaSubCategory from "../models/sub-category.js";
import { publicProducts } from "../utils/publicProduct.js";
import {
  BLOG_TAXONOMY_BODY_KEYS,
  productCategoryFilter,
  resolveBlogTaxonomy,
  validateTaxonomyReferences,
} from "../utils/productTaxonomy.js";

const streamUpload = (buffer) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.v2.uploader.upload_stream(
      { folder: "Blogs" },
      (error, result) => {
        if (result) {
          resolve(result);
        } else {
          reject(error);
        }
      },
    );
    stream.end(buffer);
  });

const parseMedia = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const normalizeMedia = async (value, files = [], limit = 10) => {
  const media = [];
  for (const item of parseMedia(value)) {
    const url = typeof item === "string" ? item : item?.secure_url;
    if (!url) continue;
    if (url.startsWith("data:")) {
      const uploaded = await cloudinary.v2.uploader.upload(url, {
        folder: "Blogs",
      });
      media.push({ id: uploaded.public_id, secure_url: uploaded.secure_url });
    } else {
      media.push({
        id:
          item?.id ||
          item?.public_id ||
          `external_${Date.now()}_${media.length}`,
        secure_url: url,
      });
    }
  }
  for (const file of files) {
    const uploaded = await streamUpload(file.buffer);
    media.push({ id: uploaded.public_id, secure_url: uploaded.secure_url });
  }
  return media.slice(0, limit);
};

const normalizeReference = (value) => {
  if (value === undefined) return undefined;
  if (!value) return null;
  if (typeof value === "object") return value._id || value.id || null;
  return String(value);
};

const lookups = {
  findCategories: (ids) =>
    AquaCategory.find({ _id: { $in: ids } })
      .select("_id")
      .lean(),
  findSubCategories: (ids) =>
    AquaSubCategory.find({ _id: { $in: ids } })
      .select("_id title category")
      .lean(),
};

// Shared with MCP (store.taxonomyError). With lists, every subcategory must
// belong to one of the categories and every related product must exist;
// without them, the original single-field rule applies unchanged.
export const validateTaxonomy = async ({
  category,
  subCategory,
  categories,
  subCategories,
  relatedProducts,
}) => {
  if (Array.isArray(categories) || Array.isArray(subCategories)) {
    const errors = await validateTaxonomyReferences(
      {
        categories: (categories ?? (category ? [category] : [])).map(String),
        subCategories: (
          subCategories ?? (subCategory ? [subCategory] : [])
        ).map(String),
      },
      lookups,
    );
    if (errors.category === "Category not found")
      return "Selected category was not found";
    if (errors.subCategory === "Subcategory not found")
      return "Selected subcategory was not found";
    const first = errors.category || errors.subCategory;
    if (first) return first;
  } else {
    const legacy = await validateSingleTaxonomy({ category, subCategory });
    if (legacy) return legacy;
  }
  if (Array.isArray(relatedProducts) && relatedProducts.length) {
    const found = await AquaProduct.countDocuments({
      _id: { $in: relatedProducts },
    });
    if (found !== new Set(relatedProducts.map(String)).size)
      return "Selected product was not found";
  }
  return "";
};

const validateSingleTaxonomy = async ({ category, subCategory }) => {
  if (category && !(await AquaCategory.exists({ _id: category }))) {
    return "Selected category was not found";
  }
  if (subCategory) {
    const subcategory = await AquaSubCategory.findById(subCategory)
      .select("category")
      .lean();
    if (!subcategory) return "Selected subcategory was not found";
    if (!category || String(subcategory.category) !== String(category)) {
      return "Selected subcategory does not belong to the category";
    }
  }
  return "";
};

const buildBlogPayload = async (req, current = null) => {
  const category = normalizeReference(req.body.category);
  const subCategory = normalizeReference(
    req.body.subCategory ?? req.body.subcategory ?? req.body.subcategory_id,
  );
  const product = normalizeReference(req.body.product);
  const payload = { ...req.body };
  for (const key of BLOG_TAXONOMY_BODY_KEYS) delete payload[key];
  delete payload.subcategory;
  // The CRM sends the single fields; the lists follow them (the primary is
  // replaced, extra entries are kept). A client that sends the lists
  // replaces them.
  const { set } = resolveBlogTaxonomy(
    {
      ...req.body,
      category,
      subCategory,
      product,
      subcategory: undefined,
      subcategory_id: undefined,
    },
    current,
  );
  Object.assign(payload, set);
  payload.titleImages = await normalizeMedia(
    req.body.titleImages ?? current?.titleImages,
    req.files?.titleImages || [],
    1,
  );
  payload.photos = await normalizeMedia(
    req.body.photos ?? current?.photos,
    req.files?.photos || [],
    10,
  );
  return payload;
};

const BlogAdd = async (req, res, next) => {
  try {
    const payload = await buildBlogPayload(req);
    // Title image is optional. Store an empty array when no image is supplied;
    // CRM and storefront render the AquaKart fallback visual.
    const taxonomyError = await validateTaxonomy(payload);
    if (taxonomyError)
      return res.status(400).json({ success: false, message: taxonomyError });
    const blog = await AquaBlog.create(payload);
    await blog.populate(["category", "subCategory", "product"]);
    return res.status(201).json({ success: true, data: blog });
  } catch (error) {
    return next(error);
  }
};
const updateBlog = async (req, res, next) => {
  try {
    const current = await AquaBlog.findById(req.params.id).lean();
    if (!current)
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    const payload = await buildBlogPayload(req, current);
    const taxonomyError = await validateTaxonomy(payload);
    if (taxonomyError)
      return res.status(400).json({ success: false, message: taxonomyError });
    const blog = await AquaBlog.findByIdAndUpdate(req.params.id, payload, {
      new: true,
      runValidators: true,
    }).populate(["category", "subCategory", "product"]);
    return res.status(200).json({ success: true, data: blog });
  } catch (error) {
    return next(error);
  }
};
const deleteBlog = async (req, res, next) => {
  try {
    const blog = await AquaBlog.findByIdAndDelete(req.params.id);
    if (!blog)
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    return res.status(200).json({ success: true, data: { id: req.params.id } });
  } catch (error) {
    return next(error);
  }
};
// Drafts never reach the storefront. Staff can ask for ?status=draft|all,
// which the route guards with checkAdmin (see blogStatusAccess).
export const PUBLISHED_FILTER = { status: { $ne: "draft" } };
export const STAFF_BLOG_STATUSES = ["draft", "all"];

const blogStatusFilter = (status) => {
  if (status === "draft") return { status: "draft" };
  if (status === "all") return {};
  return PUBLISHED_FILTER;
};

const getBlogs = async (req, res) => {
  try {
    const blogs = await AquaBlog.find(blogStatusFilter(req.query.status))
      .populate("category", "_id title")
      .populate("subCategory", "_id title category")
      .populate("product", "_id title")
      .sort({ createdAt: -1 });
    return res.status(200).json({ success: true, data: blogs });
  } catch (error) {
    return res
      .status(400)
      .json({ success: false, message: "sorry we couldn't fetch data" });
  }
};
const getBlogById = async (req, res) => {
  const { id } = req.params;
  try {
    const blogById = await AquaBlog.findOne({
      _id: id,
      ...blogStatusFilter(req.query.status),
    });
    if (!blogById)
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    // The blog's own products when it lists them; otherwise its category
    // (primary or additional), as before.
    const linked = Array.isArray(blogById.relatedProducts)
      ? blogById.relatedProducts
      : [];
    const relatedProducts = await AquaProduct.find(
      linked.length
        ? { _id: { $in: linked } }
        : productCategoryFilter(blogById.category),
    );
    return res.status(200).json({
      success: true,
      data: blogById,
      relatedProduct: publicProducts(relatedProducts),
    });
  } catch (error) {
    return res
      .status(400)
      .json({ success: false, message: "sorry we couldn't fetch blog id" });
  }
};
const getBlogByTitle = async (req, res) => {
  const { title } = req.params;
  console.log("title", title);
  try {
    const blogByTitle = await AquaBlog.findOne({ title, ...PUBLISHED_FILTER });
    return res.status(200).json({ success: true, data: blogByTitle });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: "sorry we couldn't fetch blog by title",
    });
  }
};

const getBlogBySlug = async (req, res) => {
  try {
    const slug = decodeURIComponent(req.params.slug);

    const blogBySlug = await AquaBlog.findOne({ slug, ...PUBLISHED_FILTER });

    if (!blogBySlug) {
      return res.status(404).json({
        success: false,
        message: "Blog not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: blogBySlug,
    });
  } catch (error) {
    console.error("getBlogBySlug error:", error);

    return res.status(500).json({
      success: false,
      message: "Sorry, we couldn't fetch blog by slug",
    });
  }
};

const BlogOperations = {
  BlogAdd,
  updateBlog,
  deleteBlog,
  getBlogs,
  getBlogById,
  getBlogByTitle,
  getBlogBySlug,
};
export default BlogOperations;
