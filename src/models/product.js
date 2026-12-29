import mongoose, { ObjectId } from "mongoose";
import { ProductArSchema } from "./productAr.js";

const AquaProductSchema = new mongoose.Schema({
  title: {
    type: String,
    required: [true, "please provide product name"],
    trim: true,
    maxlength: [120, "Product name should not be more than 120 characters"],
  },
  ShortName: {
    type: String,
  },
  slug: {
    type: String,
  },
  seoSlug: {
    type: String,
  },
  code: {
    type: String,
  },
  discountPriceStatus: {
    type: Boolean,
    default: false,
  },
  discountPricePercentage: {
    type: Number,
  },
  discountPrice: {
    type: Number,
  },
  keywords: {
    type: String,
  },
  price: {
    type: Number,
    required: [true, "please provide product price"],
    maxlength: [6, "Product price should not be more than 6 digits"],
  },
  description: {
    type: String,
    required: [true, "please provide product description"],
  },
  notes: {
    type: String,
    maxlength: [300, "Product Notes must not exceed 300"],
  },
  reminderPolicy: {
    regeneration: {
      enabled: { type: Boolean, default: false },
      intervalUnit: {
        type: String,
        enum: ["week", "month"],
      },
      intervalValue: { type: Number, min: 1, default: 1 },
    },
    annualService: { type: Boolean, default: true },
  },
  photos: [
    {
      id: {
        type: String,
        required: true,
      },
      secure_url: {
        type: String,
        required: true,
      },
    },
  ],
  arPhotos: [
    {
      id: {
        type: String,
        required: true,
      },
      secure_url: {
        type: String,
        required: true,
      },
      delivery_url: {
        type: String,
        required: true,
      },
    },
  ],
  // 3D/AR model, managed through /v1/product-ar only. Hidden from every query
  // that does not ask for it; public responses get publicAr() instead.
  arModel: { type: ProductArSchema, select: false, default: undefined },
  // primaryCategory / primarySubCategory are read-only aliases of the
  // primary fields (no second stored copy). Query by the stored names.
  category: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaCategory",
    alias: "primaryCategory",
  },
  subCategory: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaSubCategory",
    alias: "primarySubCategory",
  },
  // Every category/subcategory the product is listed under. `category` and
  // `subCategory` above stay the primary (first) entry for older readers;
  // see src/utils/productTaxonomy.js. Missing on products saved earlier.
  categories: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaCategory" }],
    default: undefined,
  },
  subCategories: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaSubCategory" }],
    default: undefined,
  },
  // Manual links set by staff (src/utils/productLinks.js): related items
  // shown before inferred ones, and goes-with items (never inferred).
  relatedProducts: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaProduct" }],
    default: undefined,
  },
  complementaryProducts: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaProduct" }],
    default: undefined,
  },
  blog: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaBlog",
  },
  // this field was updated in order videos later
  stock: {
    type: Number,
    required: [true, "please add a number in stock"],
  },
  brand: {
    type: String,
    required: [true, "please add a brand for clothing"],
  },
  sku: {
    type: String,
    trim: true,
  },
  gtin: {
    type: String,
    trim: true,
  },
  mpn: {
    type: String,
    trim: true,
  },
  googleProductCategory: {
    type: String,
    trim: true,
  },
  productType: {
    type: String,
    trim: true,
  },
  condition: {
    type: String,
    enum: ["new", "refurbished", "used"],
    default: "new",
  },
  shippingWeight: {
    type: String,
    trim: true,
  },
  identifierExists: {
    type: Boolean,
    default: true,
  },
  merchantEnabled: {
    type: Boolean,
    default: true,
  },
  ratings: {
    type: Number,
    default: 0,
  },
  numberOfReviews: {
    type: Number,
    default: 0,
  },
  dpPrice: {
    type: Number,
    default: 0,
  },
  reviews: [
    {
      user: {
        type: mongoose.Schema.ObjectId,
        ref: "AquaEcomUser",
        required: true,
      },
      name: {
        type: String,
        required: true,
      },
      rating: {
        type: Number,
        required: true,
        min: 1,
        max: 5,
      },
      comment: {
        type: String,
        required: true,
        maxlength: [1000, "Comment must not exceed 1000 characters"],
      },
      createdAt: {
        type: Date,
        default: Date.now,
      },
    },
  ],
  user: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaEcomUser",
  },
  createdAt: {
    type: Date,
    default: Date.now(),
  },
  // Set only for products added through the MCP server: the operation that
  // created it, so a retried request after a crash returns it instead of
  // creating a duplicate. Hidden from all existing queries.
  mcpOperation: { type: String, select: false },
});

const AquaProduct =
  mongoose.models.AquaProduct ||
  mongoose.model("AquaProduct", AquaProductSchema);

export default AquaProduct;
