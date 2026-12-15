import mongoose from "mongoose";

// Storefront V3 collection-page content, shared by categories and
// subcategories. All optional and empty on existing records: the storefront
// falls back to title/description until staff fill them in the CRM (Phase
// E). slug is stored for later; URLs stay title-based in V3.
const list = (type) => ({ type: [type], default: undefined });

const collectionContentFields = {
  slug: { type: String, trim: true },
  h1: { type: String, trim: true },
  seoTitle: { type: String, trim: true },
  metaDescription: { type: String, trim: true },
  intro: { type: String },
  guidance: { type: String },
  faqs: list(
    new mongoose.Schema(
      { question: { type: String, trim: true }, answer: { type: String } },
      { _id: false },
    ),
  ),
  featuredProducts: list({
    type: mongoose.Schema.ObjectId,
    ref: "AquaProduct",
  }),
  featuredBlogs: list({ type: mongoose.Schema.ObjectId, ref: "AquaBlog" }),
  displayOrder: { type: Number },
};

export default collectionContentFields;
