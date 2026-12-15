import mongoose from "mongoose";

const BlogSchema = new mongoose.Schema({
  titleImages: [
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
  // Alt text for the title (banner) image; optional.
  titleImageAlt: { type: String, trim: true, maxlength: 200 },
  title: {
    type: String,
    required: [true, "please provide product name"],
    trim: true,
    maxlength: [120, "Product name should not be more than 120 characters"],
  },
  slug: { type: String, trim: true },
  description: {
    type: String,
    required: [true, "please provide product description"],
  },
  keywords: {
    type: String,
  },
  keyphrases: {
    type: String,
  },
  shortDescription: {
    type: String,
    maxlength: [320, "Short description must not exceed 320 characters"],
  },
  summary: {
    type: String,
  },
  keyHighlights: [
    {
      type: String,
      trim: true,
    },
  ],
  tags: [
    {
      type: String,
      trim: true,
    },
  ],
  notes: {
    type: String,
    maxlength: [300, "Product Notes must not exceed 300"],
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
  category: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaCategory",
  },
  subCategory: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaSubCategory",
  },
  brand: {
    type: String,
    required: [true, "please add a brand for clothing"],
  },
  ratings: {
    type: Number,
    default: 0,
  },
  numberOfReviews: {
    type: Number,
    default: 0,
  },
  product: {
    type: mongoose.Schema.ObjectId,
    ref: "AquaProduct",
  },
  // Every category, subcategory and product the blog is about. The single
  // fields above stay the primary (first) entry for older readers; see
  // src/utils/productTaxonomy.js resolveBlogTaxonomy. Missing on blogs saved
  // earlier until the catalog-m2m migration backfills them.
  categories: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaCategory" }],
    default: undefined,
  },
  subCategories: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaSubCategory" }],
    default: undefined,
  },
  relatedProducts: {
    type: [{ type: mongoose.Schema.ObjectId, ref: "AquaProduct" }],
    default: undefined,
  },
  // Extra links blog automation suggests. Never applied or shown publicly:
  // staff approve one by sending it as a real link (categories /
  // subCategories / relatedProducts). Hidden from reads unless selected.
  linkSuggestions: {
    type: {
      _id: false,
      categories: [{ type: mongoose.Schema.ObjectId, ref: "AquaCategory" }],
      subCategories: [
        { type: mongoose.Schema.ObjectId, ref: "AquaSubCategory" },
      ],
      relatedProducts: [{ type: mongoose.Schema.ObjectId, ref: "AquaProduct" }],
      source: { type: String, trim: true, maxlength: 40 },
      createdAt: Date,
    },
    default: undefined,
    select: false,
  },
  reviews: [
    {
      user: {
        type: mongoose.Schema.ObjectId,
        ref: "User",
        required: true,
      },
      name: {
        type: String,
        required: true,
      },
      rating: {
        type: Number,
        required: true,
      },
      comment: {
        type: String,
        required: true,
      },
    },
  ],
  // Blogs saved before this field existed have no status and are treated as
  // published; public queries filter with { status: { $ne: "draft" } }.
  status: {
    type: String,
    enum: ["draft", "published"],
    default: "published",
    index: true,
  },
  // "ai" for drafts written by the daily Gemini job.
  generatedBy: {
    type: String,
    enum: ["staff", "ai"],
    default: "staff",
  },
  // Editorial provenance is CRM-only and excluded from normal public queries.
  sourceAiChat: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "AquaAiChatSession",
    select: false,
    index: true,
  },
  sourceAiQuestions: {
    type: [mongoose.Schema.Types.ObjectId],
    select: false,
    default: undefined,
  },
  sourceAiRequestedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "AquaAdminUser",
    select: false,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  // Set on every update (see hooks below); integrations use it as the
  // revision for conflict checks. Older blogs fall back to createdAt.
  updatedAt: Date,
  // When the blog went live through the MCP publish tool.
  publishedAt: Date,
  // Provenance for content written through the Aquakart MCP server (e.g.
  // ChatGPT), kept apart from the generatedBy enum. Not selected by default,
  // so public/CRM responses are unchanged; MCP tools select "+integration".
  integration: {
    type: {
      _id: false,
      source: { type: String, enum: ["mcp"] },
      clientId: String,
      clientName: String,
      createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "AquaAdminUser" },
      // SHA-256 of the normalized title + article text; blocks resubmitting
      // the same article as a second blog.
      contentHash: String,
      modelUsed: String,
      createdByOperation: String,
      lastUpdatedByOperation: String,
      publishedByOperation: String,
      publishedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AquaAdminUser",
      },
    },
    select: false,
    default: undefined,
  },
});

// One blog per article content from MCP; staff blogs have no such field.
BlogSchema.index(
  { "integration.contentHash": 1 },
  {
    unique: true,
    partialFilterExpression: { "integration.contentHash": { $type: "string" } },
  },
);

BlogSchema.pre(["findOneAndUpdate", "updateOne", "updateMany"], function () {
  this.set({ updatedAt: new Date() });
});

const AquaBlog =
  mongoose.models.AquaBlog || mongoose.model("AquaBlog", BlogSchema);

export default AquaBlog;
