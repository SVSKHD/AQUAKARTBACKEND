import mongoose from "mongoose";
import cloudinary from "cloudinary";
import AquaProduct from "../models/product.js";
import AquaCategory from "../models/category.js";
import AquaSubCategory from "../models/sub-category.js";
import { CloudinaryUtils } from "../utils/cloudinaryUtils/crud.js";
import { cleanProductReference as cleanObjectIdField } from "../utils/productReferences.js";
import {
  TAXONOMY_BODY_KEYS,
  currentTaxonomy,
  unlinkProductFromBlogs,
  productAnyCategoryFilter,
  resolveProductTaxonomy,
  taxonomyShapeErrors,
  validateTaxonomyReferences,
} from "../utils/productTaxonomy.js";
import {
  assertImageBuffer,
  assertImageDataUri,
  photoInputError,
  removedPhotos,
  scheduleMediaCleanup,
  scheduleUploadCleanup,
} from "../utils/catalogPhotos.js";
import { isAdminRequest } from "../middleware/user.js";
import { publicProduct, publicProducts } from "../utils/publicProduct.js";
import AquaBlog from "../models/blog.js";
import {
  isGlb,
  isZip,
  validateGlb,
  validateUsdz,
} from "../utils/arAssetValidation.js";
import {
  PRODUCT_LINK_FIELDS,
  resolveProductLinks,
  unlinkProductFromProducts,
  validateProductLinks,
} from "../utils/productLinks.js";

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const ADMIN_ROLE = 1;

const handleControllerError = (
  error,
  res,
  fallbackMessage = "Something went wrong, please try again",
) => {
  if (error?.name === "CastError") {
    return res.status(400).json({
      success: false,
      message: `Invalid value for ${error.path}`,
      field: error.path,
    });
  }
  if (error?.name === "ValidationError") {
    const fields = Object.entries(error.errors || {}).reduce(
      (acc, [field, err]) => {
        acc[field] = err.message;
        return acc;
      },
      {},
    );
    return res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: fields,
    });
  }
  if (error?.code === 11000) {
    const field = Object.keys(error.keyValue || {})[0] || "field";
    return res.status(409).json({
      success: false,
      message: `Duplicate ${field}: a product with this ${field} already exists`,
      field,
    });
  }
  console.error(`${fallbackMessage}:`, error);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
};

const streamUpload = (buffer, folder = "products", resourceType = "auto") =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.v2.uploader.upload_stream(
      { folder, resource_type: resourceType },
      (error, result) => {
        if (result) resolve(result);
        else reject(error);
      },
    );
    stream.end(buffer);
  });

const uploadDataUrl = async (
  dataUrl,
  folder = "products",
  resourceType = "image",
  uploaded = [],
) => {
  try {
    const result = await cloudinary.v2.uploader.upload(dataUrl, {
      folder,
      resource_type: resourceType,
    });
    uploaded.push({ id: result.public_id, secure_url: result.secure_url });

    return {
      id: result.public_id,
      secure_url: result.secure_url,
      delivery_url: CloudinaryUtils.cloudinaryDeliveryUrl(result.secure_url),
    };
  } catch (cloudinaryError) {
    const err = new Error(
      `Image upload failed: ${cloudinaryError?.message || "Cloudinary error"}`,
    );
    err.statusCode = 502;
    throw err;
  }
};

// Removed or deleted media is cleaned up by scheduleMediaCleanup (after the
// DB write, skipping media another record uses, with the correct
// resource_type: Cloudinary's destroy does not accept "auto").

const uploadFiles = async (
  files = [],
  folder,
  resourceType = "auto",
  tracker = [],
) => {
  const uploaded = [];
  for (const file of files) {
    if (!file?.buffer) {
      const err = new Error("Uploaded file is missing data");
      err.statusCode = 400;
      throw err;
    }
    // Product photos must be real images within the size limit.
    if (resourceType === "image") assertImageBuffer(file.buffer, file.mimetype);
    else assertArMedia(file.buffer, file.mimetype);
  }
  for (const file of files) {
    try {
      const result = await streamUpload(file.buffer, folder, resourceType);
      tracker.push({ id: result.public_id, secure_url: result.secure_url });
      uploaded.push({
        id: result.public_id,
        secure_url: result.secure_url,
        delivery_url: CloudinaryUtils.cloudinaryDeliveryUrl(result.secure_url),
      });
    } catch (cloudinaryError) {
      const err = new Error(
        `Image upload failed: ${cloudinaryError?.message || "Cloudinary error"}`,
      );
      err.statusCode = 502;
      throw err;
    }
  }
  return uploaded;
};

// Legacy arPhotos entries: a photo or a GLB/USDZ model, judged by content.
const assertArMedia = (buffer, mimetype) => {
  if (!isGlb(buffer) && !isZip(buffer)) {
    assertImageBuffer(buffer, mimetype);
    return;
  }
  const { errors } = isGlb(buffer) ? validateGlb(buffer) : validateUsdz(buffer);
  if (errors.length) throw photoInputError(errors[0].message, errors[0].code);
};

const toArray = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) return value;

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [value];
    }
  }

  return [value];
};

const isDataUrl = (value) =>
  typeof value === "string" && /^data:[\w/+.-]+;base64,/.test(value);

const normalizeBodyMedia = async (
  mediaInput,
  folder,
  resourceType = "image",
  uploaded = [],
) => {
  const mediaItems = toArray(mediaInput);
  const normalized = [];
  const dataUrlOf = (item) =>
    isDataUrl(item)
      ? item
      : item && typeof item === "object"
        ? [item.secure_url, item.url, item.src, item.dataUrl, item.base64].find(
            Boolean,
          )
        : null;
  // Check every image data URI before uploading any of them.
  if (resourceType === "image") {
    for (const item of mediaItems) {
      const value = dataUrlOf(item);
      if (isDataUrl(value)) assertImageDataUri(value);
    }
  } else {
    for (const item of mediaItems) {
      const value = dataUrlOf(item);
      if (isDataUrl(value))
        assertArMedia(Buffer.from(value.split(",")[1] || "", "base64"));
    }
  }

  for (const item of mediaItems) {
    if (!item) continue;

    if (isDataUrl(item)) {
      normalized.push(
        await uploadDataUrl(item, folder, resourceType, uploaded),
      );
      continue;
    }

    if (typeof item === "string") {
      normalized.push({
        id: `external_${Date.now()}_${normalized.length}`,
        secure_url: item,
        delivery_url: CloudinaryUtils.cloudinaryDeliveryUrl(item),
      });
      continue;
    }

    const url =
      item.secure_url || item.url || item.src || item.dataUrl || item.base64;

    if (isDataUrl(url)) {
      normalized.push(await uploadDataUrl(url, folder, resourceType, uploaded));
      continue;
    }

    if (url) {
      normalized.push({
        id:
          item.id ||
          item.public_id ||
          `external_${Date.now()}_${normalized.length}`,
        secure_url: url,
        delivery_url:
          item.delivery_url || CloudinaryUtils.cloudinaryDeliveryUrl(url),
      });
    }
  }

  return normalized;
};

const parseBoolean = (value) => {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return value;

  if (["true", "1", "yes", "on"].includes(value.toLowerCase())) return true;
  if (["false", "0", "no", "off"].includes(value.toLowerCase())) return false;

  return value;
};

const buildProductPayload = (body, extraPayload = {}) => {
  const payload = {
    ...body,
    ...extraPayload,
  };

  // Category/subcategory fields (single or lists, CRM snake_case or schema
  // names) are resolved separately by resolveProductTaxonomy.
  TAXONOMY_BODY_KEYS.forEach((key) => delete payload[key]);
  // Manual product links are resolved by resolveProductLinks.
  PRODUCT_LINK_FIELDS.forEach((key) => delete payload[key]);
  // The AR model is only changed through /v1/product-ar, which validates it.
  Object.keys(payload)
    .filter((key) => key === "arModel" || key.startsWith("arModel."))
    .forEach((key) => delete payload[key]);

  [
    "price",
    "stock",
    "discountPricePercentage",
    "discountPrice",
    "dpPrice",
  ].forEach((field) => {
    if (
      payload[field] !== undefined &&
      payload[field] !== null &&
      payload[field] !== ""
    ) {
      payload[field] = Number(payload[field]);
    }
  });

  if (payload.discountPriceStatus !== undefined) {
    payload.discountPriceStatus = parseBoolean(payload.discountPriceStatus);
  }
  if (payload.identifierExists !== undefined) {
    payload.identifierExists = parseBoolean(payload.identifierExists);
  }
  if (payload.merchantEnabled !== undefined) {
    payload.merchantEnabled = parseBoolean(payload.merchantEnabled);
  }

  payload.blog = cleanObjectIdField(payload.blog);

  Object.keys(payload).forEach((key) => {
    if (payload[key] === undefined || payload[key] === "") {
      delete payload[key];
    }
  });

  return payload;
};

const validateProductPayload = (body, { partial = false } = {}) => {
  const errors = {};

  if (!partial || body.title !== undefined) {
    if (!body.title || typeof body.title !== "string" || !body.title.trim()) {
      errors.title = "Product title is required";
    } else if (body.title.length > 120) {
      errors.title = "Product title must not exceed 120 characters";
    }
  }

  if (!partial || body.price !== undefined) {
    const price = Number(body.price);
    if (body.price === undefined || body.price === null || body.price === "") {
      errors.price = "Product price is required";
    } else if (Number.isNaN(price) || price < 0) {
      errors.price = "Product price must be a non-negative number";
    } else if (String(Math.trunc(price)).length > 6) {
      errors.price = "Product price must not exceed 6 digits";
    }
  }

  if (!partial || body.description !== undefined) {
    if (
      !body.description ||
      typeof body.description !== "string" ||
      !body.description.trim()
    ) {
      errors.description = "Product description is required";
    }
  }

  if (!partial || body.stock !== undefined) {
    const stock = Number(body.stock);
    if (body.stock === undefined || body.stock === null || body.stock === "") {
      errors.stock = "Product stock is required";
    } else if (Number.isNaN(stock) || stock < 0) {
      errors.stock = "Product stock must be a non-negative number";
    }
  }

  if (!partial || body.brand !== undefined) {
    if (!body.brand || typeof body.brand !== "string" || !body.brand.trim()) {
      errors.brand = "Product brand is required";
    }
  }

  if (body.notes && body.notes.length > 300) {
    errors.notes = "Notes must not exceed 300 characters";
  }

  if (body.blog && !isValidObjectId(cleanObjectIdField(body.blog))) {
    errors.blog = "Invalid blog id";
  }
  Object.assign(errors, taxonomyShapeErrors(resolveProductTaxonomy(body)));
  Object.assign(errors, resolveProductLinks(body).errors);

  return { isValid: Object.keys(errors).length === 0, errors };
};

const validateProductTaxonomy = (taxonomy) =>
  validateTaxonomyReferences(taxonomy, {
    findCategories: (ids) =>
      AquaCategory.find({ _id: { $in: ids } })
        .select("_id")
        .lean(),
    findSubCategories: (ids) =>
      AquaSubCategory.find({ _id: { $in: ids } })
        .select("_id title category")
        .lean(),
  });

const countProducts = (ids) =>
  AquaProduct.countDocuments({ _id: { $in: ids } });

const TAXONOMY_POPULATE = [
  { path: "category", select: "_id title" },
  { path: "subCategory", select: "_id title category" },
  { path: "categories", select: "_id title" },
  { path: "subCategories", select: "_id title category" },
];

const populateProductTaxonomy = (query) => query.populate(TAXONOMY_POPULATE);

// Related products: anything sharing one of this product's categories.
const findRelatedProducts = async (product) => {
  const { categories } = currentTaxonomy(product);
  const related = await AquaProduct.find(
    categories.length
      ? productAnyCategoryFilter(categories)
      : // Unchanged behaviour for products without a category.
        { category: product.category },
  );
  return related.filter((p) => String(p._id) !== String(product._id));
};

// ─────────────────────────────── CRUD ────────────────────────────────────

const CreateProduct = async (req, res) => {
  // New Cloudinary uploads of this request; removed if it fails.
  const uploaded = [];
  const reject = (status, body) => {
    scheduleUploadCleanup(uploaded);
    return res.status(status).json(body);
  };
  try {
    const photos = req.files?.photos || [];
    const arPhotos = req.files?.ar || [];
    const bodyPhotos = await normalizeBodyMedia(
      req.body.photos,
      "products",
      "image",
      uploaded,
    );
    const bodyArPhotos = await normalizeBodyMedia(
      req.body.arPhotos || req.body.ar,
      "ar_products",
      "auto",
      uploaded,
    );

    const totalPhotos = photos.length + bodyPhotos.length;
    const totalArPhotos = arPhotos.length + bodyArPhotos.length;

    if (totalPhotos === 0) {
      return reject(400, {
        success: false,
        message: "At least one product image is required",
      });
    }
    if (totalPhotos > 10) {
      return reject(400, {
        success: false,
        message: "A maximum of 10 product images is allowed",
      });
    }
    if (totalArPhotos > 5) {
      return reject(400, {
        success: false,
        message: "A maximum of 5 AR files is allowed",
      });
    }

    const { isValid, errors } = validateProductPayload(req.body);
    if (!isValid) {
      return reject(400, {
        success: false,
        message: "Validation failed",
        errors,
      });
    }

    const uploadedPhotos = [
      ...bodyPhotos,
      ...(await uploadFiles(photos, "products", "image", uploaded)),
    ];
    const uploadedArPhotos = [
      ...bodyArPhotos,
      ...(await uploadFiles(arPhotos, "ar_products", "auto", uploaded)),
    ];

    const payload = buildProductPayload(req.body, {
      photos: uploadedPhotos,
      arPhotos: uploadedArPhotos,
      user: req.user?._id,
    });

    const taxonomy = resolveProductTaxonomy(req.body);
    const taxonomyErrors = await validateProductTaxonomy(taxonomy);
    if (Object.keys(taxonomyErrors).length) {
      return reject(400, {
        success: false,
        message: "Invalid product category mapping",
        errors: taxonomyErrors,
      });
    }
    Object.assign(payload, taxonomy.set);

    const links = resolveProductLinks(req.body);
    const linkErrors = await validateProductLinks(links.set, countProducts);
    if (Object.keys(linkErrors).length) {
      return reject(400, {
        success: false,
        message: "Invalid linked products",
        errors: linkErrors,
      });
    }
    Object.assign(payload, links.set);

    const product = await AquaProduct.create(payload);
    await product.populate(TAXONOMY_POPULATE);
    return res.status(201).json({ success: true, data: product });
  } catch (error) {
    scheduleUploadCleanup(uploaded);
    if (error?.statusCode) {
      return res
        .status(error.statusCode)
        .json({ success: false, message: error.message });
    }
    return handleControllerError(error, res, "Failed to create product");
  }
};

const updateProduct = async (req, res) => {
  // New Cloudinary uploads of this request; removed if it fails.
  const uploaded = [];
  const reject = (status, body) => {
    scheduleUploadCleanup(uploaded);
    return res.status(status).json(body);
  };
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return reject(400, { success: false, message: "Invalid product id" });
    }

    const product = await AquaProduct.findById(id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const { isValid, errors } = validateProductPayload(req.body, {
      partial: true,
    });
    if (!isValid) {
      return reject(400, {
        success: false,
        message: "Validation failed",
        errors,
      });
    }

    const files = req.files || {};
    const newPhotos = files.photos || [];
    const newArPhotos = files.ar || [];
    const bodyPhotos = await normalizeBodyMedia(
      req.body.photos,
      "products",
      "image",
      uploaded,
    );
    const bodyArPhotos = await normalizeBodyMedia(
      req.body.arPhotos || req.body.ar,
      "ar_products",
      "auto",
      uploaded,
    );

    const totalNewPhotos = newPhotos.length + bodyPhotos.length;
    const totalNewArPhotos = newArPhotos.length + bodyArPhotos.length;

    if (totalNewPhotos > 10) {
      return reject(400, {
        success: false,
        message: "A maximum of 10 product images is allowed",
      });
    }
    if (totalNewArPhotos > 5) {
      return reject(400, {
        success: false,
        message: "A maximum of 5 AR files is allowed",
      });
    }

    let photosPayload = product.photos;
    let arPayload = product.arPhotos;

    // The CRM sends the full list back: photos it keeps arrive as their
    // existing { id, secure_url }. Only photos missing from the new list are
    // deleted from Cloudinary, after the update is saved (see below).
    let removedProductPhotos = [];
    let removedArPhotos = [];
    if (totalNewPhotos > 0) {
      photosPayload = [
        ...bodyPhotos,
        ...(await uploadFiles(newPhotos, "products", "image", uploaded)),
      ];
      removedProductPhotos = removedPhotos(product.photos || [], photosPayload);
    }
    if (totalNewArPhotos > 0) {
      arPayload = [
        ...bodyArPhotos,
        ...(await uploadFiles(newArPhotos, "ar_products", "auto", uploaded)),
      ];
      removedArPhotos = removedPhotos(product.arPhotos || [], arPayload);
    }

    const updatePayload = buildProductPayload(req.body, {
      photos: photosPayload,
      arPhotos: arPayload,
    });
    delete updatePayload._id;
    delete updatePayload.reviews;
    delete updatePayload.ratings;
    delete updatePayload.numberOfReviews;

    // Only checked when the request changes the taxonomy, so older
    // products with a broken mapping can still get other edits.
    const taxonomy = resolveProductTaxonomy(req.body, product);
    if (Object.keys(taxonomy.set).length) {
      const taxonomyErrors = await validateProductTaxonomy(taxonomy);
      if (Object.keys(taxonomyErrors).length) {
        return reject(400, {
          success: false,
          message: "Invalid product category mapping",
          errors: taxonomyErrors,
        });
      }
      Object.assign(updatePayload, taxonomy.set);
    }

    const links = resolveProductLinks(req.body, id);
    const linkErrors = await validateProductLinks(links.set, countProducts);
    if (Object.keys(linkErrors).length) {
      return reject(400, {
        success: false,
        message: "Invalid linked products",
        errors: linkErrors,
      });
    }
    Object.assign(updatePayload, links.set);

    const updated = await AquaProduct.findByIdAndUpdate(id, updatePayload, {
      new: true,
      runValidators: true,
    });
    if (!updated) {
      // Deleted while this update was running.
      scheduleUploadCleanup(uploaded);
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    await updated.populate(TAXONOMY_POPULATE);

    // After the update is saved; media another record uses is kept.
    scheduleMediaCleanup([...removedProductPhotos, ...removedArPhotos]);

    return res.status(200).json({
      success: true,
      message: "Product updated successfully",
      data: updated,
    });
  } catch (error) {
    scheduleUploadCleanup(uploaded);
    if (error?.statusCode) {
      return res
        .status(error.statusCode)
        .json({ success: false, message: error.message });
    }
    return handleControllerError(error, res, "Failed to update product");
  }
};

const deleteProduct = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product id" });
    }

    const product = await AquaProduct.findById(id, "+arModel");
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    await AquaProduct.findByIdAndDelete(id);
    // Blogs keep no link to a product that no longer exists.
    await unlinkProductFromBlogs(AquaBlog, id);
    await unlinkProductFromProducts(AquaProduct, id);
    // Only after the record is gone, so a failed delete keeps its images;
    // media another record uses is kept.
    scheduleMediaCleanup([
      ...(product.photos || []),
      ...(product.arPhotos || []),
      ...["glb", "usdz", "poster"]
        .map((kind) => product.arModel?.[kind])
        .filter(Boolean),
    ]);

    return res
      .status(200)
      .json({ success: true, message: "Product deleted successfully" });
  } catch (error) {
    return handleControllerError(error, res, "Failed to delete product");
  }
};

const getAllProducts = async (req, res) => {
  try {
    const { query } = req.query;
    // The dealer price is staff-only: an admin token is required, whatever
    // the query says (the CRM sends query=crm with its admin token).
    const includeDealerPrice = query !== "ecom" && (await isAdminRequest(req));

    let products = await populateProductTaxonomy(
      AquaProduct.find({}).select(includeDealerPrice ? "" : "-dpPrice"),
    );

    if (query === "ecom") {
      products = products.map((product) => ({
        ...product._doc,
        photos: (product.photos || []).map((photo) => ({
          ...photo._doc,
          delivery_url: CloudinaryUtils.cloudinaryDeliveryUrl(photo.secure_url),
        })),
        arPhotos: (product.arPhotos || []).map((photo) => ({
          ...photo._doc,
          delivery_url: CloudinaryUtils.cloudinaryDeliveryUrl(photo.secure_url),
        })),
      }));
    }

    return res.status(200).json({
      success: true,
      count: products.length,
      data: includeDealerPrice ? products : publicProducts(products),
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to fetch products");
  }
};

const getLimitedProducts = async (req, res) => {
  try {
    const { count } = req.params;
    const limit = parseInt(count, 10);

    if (Number.isNaN(limit) || limit <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Count must be a positive integer" });
    }

    const products = await AquaProduct.find({}).limit(limit);
    return res.status(200).json({
      success: true,
      count: products.length,
      data: publicProducts(products),
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to fetch products");
  }
};

const getProduct = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product id" });
    }

    const product = await AquaProduct.findById(id, "+arModel").populate(
      "category",
    );
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const relatedProducts = await findRelatedProducts(product);

    return res.status(200).json({
      success: true,
      data: publicProduct(product),
      related: publicProducts(relatedProducts),
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to fetch product");
  }
};

const getProductByTitle = async (req, res) => {
  try {
    const { title } = req.params;
    if (!title || !title.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Product title is required" });
    }

    const product = await AquaProduct.findOne({ title }, "+arModel").populate(
      "category",
    );
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const relatedProducts = await findRelatedProducts(product);

    return res.status(200).json({
      success: true,
      data: publicProduct(product),
      related: publicProducts(relatedProducts),
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to fetch product");
  }
};

const getProductByQuery = async (req, res) => {
  try {
    const { searchField, value } = req.query;

    if (!searchField || !value) {
      return res.status(400).json({
        success: false,
        message: "Both searchField and value are required",
      });
    }

    const allowedFields = [
      "title",
      "slug",
      "seoSlug",
      "code",
      "ShortName",
      "brand",
    ];
    if (!allowedFields.includes(searchField)) {
      return res.status(400).json({
        success: false,
        message: `searchField must be one of: ${allowedFields.join(", ")}`,
      });
    }

    const product = await AquaProduct.findOne(
      { [searchField]: value },
      "+arModel",
    ).populate("category");

    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const relatedProducts = await findRelatedProducts(product);

    return res.status(200).json({
      success: true,
      data: publicProduct(product),
      related: publicProducts(relatedProducts),
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to fetch product");
  }
};

// ─────────────────────────────── Reviews ─────────────────────────────────

const addRatingsComments = async (req, res) => {
  try {
    const { id } = req.params;
    const { rating, comment } = req.body;

    if (!isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product id" });
    }
    if (rating === undefined || rating === null || rating === "") {
      return res
        .status(400)
        .json({ success: false, message: "Rating is required" });
    }
    if (!comment || typeof comment !== "string" || !comment.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Comment is required" });
    }
    if (comment.length > 1000) {
      return res.status(400).json({
        success: false,
        message: "Comment must not exceed 1000 characters",
      });
    }

    const parsedRating = Number(rating);
    if (Number.isNaN(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({
        success: false,
        message: "Rating must be a number between 1 and 5",
      });
    }

    if (!req.user?._id) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication required" });
    }

    const product = await AquaProduct.findById(id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const existingIndex = product.reviews.findIndex(
      (r) => r.user.toString() === req.user._id.toString(),
    );

    const reviewerName = req.user.firstName
      ? `${req.user.firstName} ${req.user.lastName || ""}`.trim()
      : req.user.name || "Anonymous";

    if (existingIndex !== -1) {
      product.reviews[existingIndex].rating = parsedRating;
      product.reviews[existingIndex].comment = comment;
      product.reviews[existingIndex].createdAt = new Date();
    } else {
      product.reviews.push({
        user: req.user._id,
        name: reviewerName,
        rating: parsedRating,
        comment,
        createdAt: new Date(),
      });
    }

    product.numberOfReviews = product.reviews.length;
    product.ratings =
      product.reviews.reduce((acc, r) => acc + r.rating, 0) /
      product.reviews.length;

    await product.save();

    return res.status(200).json({
      success: true,
      message:
        existingIndex !== -1
          ? "Review updated successfully"
          : "Review added successfully",
      data: {
        ratings: product.ratings,
        numberOfReviews: product.numberOfReviews,
        reviews: product.reviews,
      },
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to save review");
  }
};

const getProductReviews = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product id" });
    }

    const product = await AquaProduct.findById(id)
      .select("title ratings numberOfReviews reviews")
      .populate("reviews.user", "firstName lastName");

    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const sortedReviews = [...product.reviews]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((review) => {
        const fallbackName =
          `${review.user?.firstName || ""} ${review.user?.lastName || ""}`.trim() ||
          "Anonymous";

        return {
          _id: review._id,
          user: review.user?._id || review.user,
          name:
            review.name && review.name !== "Anonymous"
              ? review.name
              : fallbackName,
          rating: review.rating,
          comment: review.comment,
          createdAt: review.createdAt,
        };
      });

    return res.status(200).json({
      success: true,
      data: {
        productId: product._id,
        title: product.title,
        ratings: product.ratings,
        numberOfReviews: product.numberOfReviews,
        reviews: sortedReviews,
      },
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to fetch product reviews");
  }
};

const updateRatingsComments = async (req, res) => {
  try {
    const { id } = req.params;
    const { rating, comment } = req.body;

    if (!isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product id" });
    }
    if (rating === undefined || rating === null || rating === "") {
      return res
        .status(400)
        .json({ success: false, message: "Rating is required" });
    }
    if (!comment || typeof comment !== "string" || !comment.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Comment is required" });
    }
    if (comment.length > 1000) {
      return res.status(400).json({
        success: false,
        message: "Comment must not exceed 1000 characters",
      });
    }

    const parsedRating = Number(rating);
    if (Number.isNaN(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({
        success: false,
        message: "Rating must be a number between 1 and 5",
      });
    }

    if (!req.user?._id) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication required" });
    }

    const product = await AquaProduct.findById(id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const existingReview = product.reviews.find(
      (r) => r.user.toString() === req.user._id.toString(),
    );
    if (!existingReview) {
      return res.status(404).json({
        success: false,
        message: "You have not reviewed this product yet",
      });
    }

    existingReview.rating = parsedRating;
    existingReview.comment = comment;
    existingReview.name = req.user.firstName
      ? `${req.user.firstName} ${req.user.lastName || ""}`.trim()
      : req.user.name || "Anonymous";
    existingReview.createdAt = new Date();

    product.numberOfReviews = product.reviews.length;
    product.ratings =
      product.reviews.reduce((acc, r) => acc + r.rating, 0) /
      product.reviews.length;

    await product.save();

    return res.status(200).json({
      success: true,
      message: "Review updated successfully",
      data: {
        ratings: product.ratings,
        numberOfReviews: product.numberOfReviews,
        reviews: product.reviews,
      },
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to update review");
  }
};

const deleteReview = async (req, res) => {
  try {
    const { id } = req.params;
    const { reviewId } = req.query;

    if (!isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product id" });
    }
    if (!reviewId) {
      return res.status(400).json({
        success: false,
        message: "reviewId query parameter is required",
      });
    }
    if (!isValidObjectId(reviewId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid reviewId" });
    }
    if (!req.user?._id) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication required" });
    }

    const product = await AquaProduct.findById(id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const reviewIndex = product.reviews.findIndex(
      (r) => r._id.toString() === reviewId,
    );
    if (reviewIndex === -1) {
      return res
        .status(404)
        .json({ success: false, message: "Review not found" });
    }

    const review = product.reviews[reviewIndex];
    const isOwner = review.user.toString() === req.user._id.toString();
    const isAdmin = Number(req.user.role) === ADMIN_ROLE;

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not allowed to delete this review",
      });
    }

    product.reviews.splice(reviewIndex, 1);
    product.numberOfReviews = product.reviews.length;
    product.ratings =
      product.reviews.length > 0
        ? product.reviews.reduce((acc, r) => acc + r.rating, 0) /
          product.reviews.length
        : 0;

    await product.save();

    return res.status(200).json({
      success: true,
      message: "Review deleted successfully",
      data: {
        ratings: product.ratings,
        numberOfReviews: product.numberOfReviews,
      },
    });
  } catch (error) {
    return handleControllerError(error, res, "Failed to delete review");
  }
};

const ProductOperations = {
  getAllProducts,
  getProduct,
  getProductByTitle,
  getProductByQuery,
  getLimitedProducts,
  CreateProduct,
  updateProduct,
  deleteProduct,
  addRatingsComments,
  getProductReviews,
  deleteReview,
  updateRatingsComments,
};

export default ProductOperations;
