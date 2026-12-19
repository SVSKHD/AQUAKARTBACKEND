import AquaBlog from "../../../models/blog.js";
import AquaCategory from "../../../models/category.js";
import AquaSubCategory from "../../../models/sub-category.js";
import AquaProduct from "../../../models/product.js";
import ContentTopic from "../../../models/content/contentTopic.js";
import BlogsIndex from "../../../models/content/blogsIndex.js";
import { normalizeTitle, trigrams } from "../../lib/dedupe.js";

// Identity the pipeline uses with the blog tools (no OAuth client involved).
export const CONTENT_CLIENT_ID = "content-automation";

// Data access for the blog stages. Read-only on blogs and the catalogue;
// writes only to content_topics and blogs_index. Tests use an in-memory fake
// with the same methods.

const MAX_PRODUCTS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
// A reservation from a job that never finished is released after this.
const STALE_RESERVATION_MS = 2 * DAY_MS;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole words only, so "ro" doesn't match "pressure".
export const wordPattern = (word) => `\\b${escapeRegex(word)}\\b`;

// Topics for a focus: saved with it, or saved without a focus and
// mentioning one of its keywords.
export const focusFilter = ({ id, keywords = [] }) => {
  const words = keywords.map((w) => String(w).trim()).filter(Boolean);
  const legacy = words.length
    ? [
        {
          $and: [
            { $or: [{ focus: null }, { focus: { $exists: false } }] },
            {
              $or: ["title", "keyword", "cluster"].flatMap((field) =>
                words.map((w) => ({
                  [field]: { $regex: wordPattern(w), $options: "i" },
                })),
              ),
            },
          ],
        },
      ]
    : [];
  return { $or: [{ focus: id }, ...legacy] };
};

export const createBlogRepo = ({
  Blog = AquaBlog,
  Category = AquaCategory,
  SubCategory = AquaSubCategory,
  Product = AquaProduct,
  Topic = ContentTopic,
  Index = BlogsIndex,
} = {}) => ({
  async loadCatalog() {
    const [categories, subCategories, products] = await Promise.all([
      Category.find({}).select("title").sort({ title: 1 }).lean(),
      SubCategory.find({}).select("title category").lean(),
      Product.find({})
        .select("title brand category subCategory")
        .sort({ _id: -1 })
        .limit(MAX_PRODUCTS)
        .lean(),
    ]);
    return {
      categories: categories.filter((c) => c.title),
      subCategories: subCategories.filter((s) => s.title),
      products: products.filter((p) => p.title),
    };
  },

  async slugExists(slug) {
    return Boolean(await Blog.exists({ slug }));
  },

  async uniqueSlug(base) {
    let slug = base;
    for (let suffix = 2; await Blog.exists({ slug }); suffix += 1)
      slug = `${base}-${suffix}`;
    return slug;
  },

  async listIndex() {
    return Index.find({})
      .select("title slug trigrams embedding embeddingModel")
      .lean();
  },

  // Brings blogs_index up to date with the blogs collection (titles and
  // slugs), then embeds up to `limit` entries missing an embedding for the
  // current model. `embed` may be null (Cloudflare not configured).
  async refreshIndex({ embed, embeddingModel, limit = 64, now = new Date() }) {
    const [blogs, entries] = await Promise.all([
      Blog.find({}).select("title slug status updatedAt createdAt").lean(),
      Index.find({}).select("blog title slug").lean(),
    ]);
    const known = new Map(entries.map((e) => [String(e.blog), e]));
    let indexed = 0;
    for (const blog of blogs) {
      if (!blog.title) continue;
      const entry = known.get(String(blog._id));
      if (
        entry &&
        entry.title === blog.title &&
        entry.slug === (blog.slug || null)
      )
        continue;
      await Index.updateOne(
        { blog: blog._id },
        {
          $set: {
            title: blog.title,
            slug: blog.slug || null,
            normalizedTitle: normalizeTitle(blog.title),
            trigrams: trigrams(blog.title),
            blogStatus: blog.status || "published",
            blogUpdatedAt: blog.updatedAt || blog.createdAt || null,
            indexedAt: now,
          },
          // A changed title needs a new embedding.
          $unset: { embedding: "", embeddingModel: "" },
        },
        { upsert: true },
      );
      indexed += 1;
    }
    const live = new Set(blogs.map((b) => String(b._id)));
    const stale = entries.filter((e) => !live.has(String(e.blog)));
    if (stale.length)
      await Index.deleteMany({ _id: { $in: stale.map((e) => e._id) } });

    let embedded = 0;
    if (embed) {
      const missing = await Index.find({
        embeddingModel: { $ne: embeddingModel },
      })
        .select("title")
        .limit(limit)
        .lean();
      if (missing.length) {
        const vectors = await embed(missing.map((m) => m.title));
        for (const [i, row] of missing.entries()) {
          await Index.updateOne(
            { _id: row._id },
            { $set: { embedding: vectors[i], embeddingModel } },
          );
          embedded += 1;
        }
      }
    }
    return { indexed, removed: stale.length, embedded };
  },

  async listTopicTitles() {
    const rows = await Topic.find({ status: { $ne: "blocked" } })
      .select("title")
      .lean();
    return rows.map((row) => row.title);
  },

  async insertTopics(topics, now = new Date()) {
    let inserted = 0;
    for (const topic of topics) {
      try {
        const result = await Topic.updateOne(
          { slug: topic.slug },
          { $setOnInsert: { ...topic, status: "available", createdAt: now } },
          { upsert: true },
        );
        inserted += result.upsertedCount || 0;
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
    }
    return inserted;
  },

  async reservedTopicFor(jobId) {
    return Topic.findOne({ status: "reserved", reservedBy: jobId }).lean();
  },

  // Atomically reserves the least-used topic that is free: available, or
  // used longer ago than the cooldown, or stuck in an old reservation.
  // With focus ({ id, keywords }): only topics saved with that focus, or
  // older topics without one whose title/keyword/cluster mention a keyword.
  async reserveTopic({ jobId, cooldownDays, now = new Date(), focus = null }) {
    const state = {
      $or: [
        { status: "available" },
        {
          status: "used",
          usedAt: { $lt: new Date(now - cooldownDays * DAY_MS) },
        },
        {
          status: "reserved",
          updatedAt: { $lt: new Date(now - STALE_RESERVATION_MS) },
        },
      ],
    };
    const free = focus ? { $and: [state, focusFilter(focus)] } : state;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = await Topic.findOne(free)
        .sort({ useCount: 1, createdAt: 1 })
        .select("_id")
        .lean();
      if (!candidate) return null;
      const reserved = await Topic.findOneAndUpdate(
        { _id: candidate._id, ...free },
        { $set: { status: "reserved", reservedBy: jobId } },
        { returnDocument: "after" },
      ).lean();
      if (reserved) return reserved;
    }
    return null;
  },

  // Topics used in the last `days` days (for the topic mix of spare posts).
  async recentTopics(days, now = new Date()) {
    return Topic.find({
      status: "used",
      usedAt: { $gte: new Date(now - days * DAY_MS) },
    })
      .select("title keyword cluster focus")
      .limit(500)
      .lean();
  },

  async markTopicUsed(topicId, now = new Date()) {
    await Topic.updateOne(
      // Only from available/reserved, so a spare post marked used when it was
      // finished is not counted twice when it is drafted.
      { _id: topicId, status: { $in: ["available", "reserved"] } },
      {
        $set: { status: "used", usedAt: now, reservedBy: null },
        $inc: { useCount: 1 },
      },
    );
  },

  // Catalogue products a social picture may show (creative system v2): title,
  // brand, category name and the first stored photo (a reference for the
  // image model). Unknown or malformed ids are skipped.
  async loadProductRefs(ids = []) {
    const valid = [...new Set(ids.map(String))]
      .filter((id) => /^[a-f0-9]{24}$/i.test(id))
      .slice(0, 6);
    if (!valid.length) return [];
    const rows = await Product.find({ _id: { $in: valid } })
      .select("title brand category photos")
      .populate({ path: "category", select: "title", model: Category })
      .lean();
    return rows
      .filter((p) => p.title)
      .map((p) => ({
        id: String(p._id),
        title: p.title,
        brand: p.brand || null,
        category: p.category?.title || null,
        photoUrl:
          (p.photos || []).find((photo) =>
            /^https:\/\/res\.cloudinary\.com\//i.test(photo?.secure_url || ""),
          )?.secure_url || null,
      }));
  },

  // An existing blog a banner job works on (null when it is gone).
  async loadBlogForBanner(blogId) {
    if (!/^[a-f0-9]{24}$/i.test(String(blogId || ""))) return null;
    return Blog.findById(blogId)
      .select(
        "title slug status shortDescription summary description titleImages product relatedProducts",
      )
      .lean();
  },

  // Blogs without a title image, newest first. status "published" also
  // covers old blogs saved before the status field existed (the blog tools
  // treat a missing status as published).
  async listImagelessBlogs({ status = "draft", limit = 50, skip = 0 } = {}) {
    const noImage = {
      $or: [{ titleImages: { $exists: false } }, { titleImages: { $size: 0 } }],
    };
    const byStatus =
      status === "published"
        ? // null also matches a missing field. (Read-only filter; written
          // this way so the "never set status published" guard test stays
          // strict.)
          { status: { $in: ["published", null] } }
        : { status: "draft" };
    const filter = { $and: [noImage, byStatus] };
    const [rows, total] = await Promise.all([
      Blog.find(filter)
        .select("title slug status createdAt shortDescription")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Blog.countDocuments(filter),
    ]);
    return { rows, total };
  },

  async listImagelessDrafts(options = {}) {
    return this.listImagelessBlogs({ ...options, status: "draft" });
  },

  // True for a draft created by content automation (safe to adopt/delete).
  async isOurDraft(blogId) {
    const blog = await Blog.findById(blogId)
      .select("status +integration")
      .lean();
    return Boolean(
      blog &&
      blog.status === "draft" &&
      blog.integration?.clientId === CONTENT_CLIENT_ID,
    );
  },

  // Rollback: removes only an unpublished draft this pipeline created.
  async deleteDraft(blogId) {
    const result = await Blog.deleteOne({
      _id: blogId,
      status: "draft",
      "integration.clientId": CONTENT_CLIENT_ID,
    });
    return result.deletedCount === 1;
  },

  async blockTopic(topicId, reason) {
    await Topic.updateOne(
      { _id: topicId },
      { $set: { status: "blocked", reservedBy: null, blockedReason: reason } },
    );
  },
});
