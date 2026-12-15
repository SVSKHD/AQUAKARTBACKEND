// Explicit contract for the public recent-purchases feed (query params are
// parsed in a service, so swagger-autogen cannot infer them).
export const applyStorefrontDocs = (doc) => {
  const hour = {
    type: "string",
    format: "date-time",
    "x-nullable": true,
    description: "Rounded down to the hour",
  };
  const product = {
    productName: { type: "string", example: "Kent Automatic Softener 8L" },
    productSlug: { type: "string", "x-nullable": true },
    productId: { type: "string", "x-nullable": true },
  };
  const path = "/v1/storefront/recent-purchases";
  doc.paths[path] = {
    ...doc.paths[path],
    get: {
      ...doc.paths[path]?.get,
      tags: doc.paths[path]?.get?.tags || ["Storefront"],
      summary: "Recent purchases and most-bought products",
      description:
        "Public, anonymous demand feed from invoices (quotations excluded) for social proof on the store. Returns product details, a locality picked from the address and an hour-rounded time only; never names, phones, emails, invoice numbers or full addresses. Cached for 60s (CDN 300s).",
      produces: ["application/json"],
      parameters: [
        {
          name: "area",
          in: "query",
          type: "string",
          maxLength: 60,
          description:
            "Optional locality, matched case-insensitively as literal text in the invoice address (e.g. Kondapur)",
        },
        {
          name: "limit",
          in: "query",
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 10,
          description:
            "Recent purchase lines to return; out-of-range values are clamped",
        },
        {
          name: "days",
          in: "query",
          type: "integer",
          minimum: 1,
          maximum: 90,
          default: 30,
          description:
            "Look-back window in days; out-of-range values are clamped",
        },
      ],
      responses: {
        200: {
          description: "OK",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              data: {
                type: "object",
                properties: {
                  area: { type: "string", "x-nullable": true },
                  days: { type: "integer", example: 30 },
                  recent: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        ...product,
                        quantity: { type: "integer", example: 1 },
                        area: {
                          type: "string",
                          "x-nullable": true,
                          example: "Gachibowli",
                        },
                        purchasedAt: hour,
                      },
                    },
                  },
                  trending: {
                    type: "array",
                    description:
                      "Top 5 products by invoice count in the window",
                    items: {
                      type: "object",
                      properties: {
                        ...product,
                        orders: { type: "integer" },
                        units: { type: "integer" },
                        lastPurchasedAt: hour,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        500: {
          description: "Database failure",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", example: false },
              message: { type: "string" },
            },
          },
        },
      },
    },
  };

  const areasPath = "/v1/storefront/demand-areas";
  doc.paths[areasPath] = {
    ...doc.paths[areasPath],
    get: {
      ...doc.paths[areasPath]?.get,
      tags: doc.paths[areasPath]?.get?.tags || ["Storefront"],
      summary: "Orders per locality with each one's most-bought products",
      description:
        "Public, anonymous demand by area for the store's hot-picks map. Counts invoices (quotations excluded) per locality picked from the address; invoices that only name the city are left out. Returns locality names, counts and product details only; never names, phones, emails, invoice numbers or addresses. Up to 40 areas, 3 products each. Cached for 300s (CDN 900s).",
      produces: ["application/json"],
      parameters: [
        {
          name: "days",
          in: "query",
          type: "integer",
          minimum: 1,
          maximum: 90,
          default: 90,
          description:
            "Look-back window in days; out-of-range values are clamped",
        },
      ],
      responses: {
        200: {
          description: "OK",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              data: {
                type: "object",
                properties: {
                  days: { type: "integer", example: 90 },
                  areas: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        area: { type: "string", example: "Kondapur" },
                        orders: { type: "integer", example: 12 },
                        lastPurchasedAt: hour,
                        top: {
                          type: "array",
                          items: {
                            type: "object",
                            properties: {
                              ...product,
                              orders: { type: "integer", example: 5 },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        500: {
          description: "Database failure",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", example: false },
              message: { type: "string" },
            },
          },
        },
      },
    },
  };
  // Storefront V3 page endpoints (C3). Response shapes are built in
  // src/controllers/storefrontCatalog.js; ranking in
  // src/services/catalogRelevance.js.
  const failure = (description) => ({
    description,
    schema: {
      type: "object",
      properties: {
        success: { type: "boolean", example: false },
        message: { type: "string" },
      },
    },
  });
  const ref = {
    type: "object",
    properties: {
      _id: { type: "string" },
      title: { type: "string", example: "Water Softeners" },
      slug: { type: "string", "x-nullable": true },
    },
  };
  const card = {
    type: "object",
    description:
      "Public product: everything the product API returns except dpPrice, the reviews list, user and internal fields",
    additionalProperties: true,
  };
  const guide = {
    type: "object",
    description:
      "Published blog as a card: _id, slug, title, shortDescription, summary, keyHighlights, keywords, tags, titleImages, titleImageAlt, the taxonomy and product ids, createdAt, updatedAt, publishedAt, readingMinutes. No article body.",
    additionalProperties: true,
  };
  const list = (items, description) => ({ type: "array", description, items });

  const productPagePath = "/v1/storefront/product/{slug}";
  doc.paths[productPagePath] = {
    get: {
      tags: ["Storefront"],
      summary: "Everything a product page needs, in one call",
      description:
        "Public and read-only. Finds the product by slug, then seoSlug, then id. Related products: staff-set relatedProducts first (in their order), then the same subcategory, then the same category; in stock first; never the product itself, its goes-with items or unrelated filler (an empty list means nothing relevant). Guides: published blogs only; a direct product link first (product.blog, blog.product or blog.relatedProducts), then the same subcategory, then the same category; newest first. Cached for 60s (CDN 300s); a 404 is not cached.",
      produces: ["application/json"],
      parameters: [
        {
          name: "slug",
          in: "path",
          required: true,
          type: "string",
          description: "Product slug, seoSlug or id",
        },
      ],
      responses: {
        200: {
          description: "OK",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              data: {
                type: "object",
                properties: {
                  product: {
                    ...card,
                    description: `${card.description}. category, subCategory, categories[] and subCategories[] are populated as { _id, title, slug } (subcategories also carry category).`,
                  },
                  collections: {
                    type: "object",
                    description:
                      "Every collection the product is listed under; the primary alone for products without lists",
                    properties: {
                      categories: list(ref),
                      subCategories: list(ref),
                    },
                  },
                  related: list(card, "Up to 8"),
                  complementary: list(
                    card,
                    "Goes-with products set by staff, in their order (up to 6); never inferred",
                  ),
                  guides: list(guide, "Up to 6"),
                  reviews: {
                    type: "object",
                    description:
                      "Summary only; the reviews themselves come from GET /v1/product/review/{id}",
                    properties: {
                      average: { type: "number", example: 4.5 },
                      count: { type: "integer", example: 12 },
                    },
                  },
                },
              },
            },
          },
        },
        404: failure("Product not found"),
        500: failure("Database failure"),
      },
    },
  };

  const collectionPagePath = "/v1/storefront/collection/{type}/{title}";
  doc.paths[collectionPagePath] = {
    get: {
      tags: ["Storefront"],
      summary: "Everything a category or subcategory page needs, in one call",
      description:
        "Public and read-only. Finds the collection by exact title (as the live URLs use), then case-insensitive title, then stored slug, then id. Products: every product listed under it (primary or additional), staff-featured first in their order, then in stock first. Guides: published blogs only; staff-featured first, then tagged with this subcategory, then with this category (for a subcategory, its parent category last); newest first; up to 6. Cached for 60s (CDN 300s); a 404 is not cached.",
      produces: ["application/json"],
      parameters: [
        {
          name: "type",
          in: "path",
          required: true,
          type: "string",
          enum: ["category", "subcategory"],
        },
        {
          name: "title",
          in: "path",
          required: true,
          type: "string",
          description: "Collection title (URL-encoded), slug or id",
        },
      ],
      responses: {
        200: {
          description: "OK",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              data: {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["category", "subcategory"] },
                  collection: {
                    type: "object",
                    description:
                      "The category or subcategory with its page content when set: slug, h1, seoTitle, metaDescription, intro, guidance, faqs[{question, answer}], featuredProducts, featuredBlogs, displayOrder",
                    additionalProperties: true,
                  },
                  parent: {
                    ...ref,
                    "x-nullable": true,
                    description:
                      "Parent category of a subcategory; null for a category",
                  },
                  subCategories: list(
                    ref,
                    "A category's subcategories, or a subcategory's siblings (itself included); by displayOrder, then title",
                  ),
                  products: list(card),
                  guides: list(guide, "Up to 6"),
                },
              },
            },
          },
        },
        400: failure("type must be category or subcategory"),
        404: failure("Category not found / Subcategory not found"),
        500: failure("Database failure"),
      },
    },
  };
  return doc;
};
