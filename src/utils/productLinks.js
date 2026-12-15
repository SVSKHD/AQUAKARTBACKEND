// Manual product-to-product links set by staff: relatedProducts[] (shown as
// "related" first, before anything inferred from categories) and
// complementaryProducts[] (goes-with items such as a pre-filter for an RO;
// never filled automatically). Both are optional and missing on products
// saved earlier.
import mongoose from "mongoose";
import { parseIdList } from "./productTaxonomy.js";

export const PRODUCT_LINK_FIELDS = ["relatedProducts", "complementaryProducts"];
export const MAX_PRODUCT_LINKS = 24;

/**
 * Reads the link lists a request sends. A field that is not sent is left
 * alone; null, "" or [] clears it. The product itself is dropped.
 * @returns {{ set: object, errors: object }}
 */
export const resolveProductLinks = (body = {}, selfId = null) => {
  const set = {};
  const errors = {};
  for (const field of PRODUCT_LINK_FIELDS) {
    const ids = parseIdList(body[field]);
    if (ids === undefined) continue;
    const list = ids.filter((id) => !selfId || id !== String(selfId));
    if (list.some((id) => !mongoose.Types.ObjectId.isValid(id)))
      errors[field] = `Invalid ${field} id`;
    else if (list.length > MAX_PRODUCT_LINKS)
      errors[field] = `At most ${MAX_PRODUCT_LINKS} ${field} are allowed`;
    else set[field] = list;
  }
  return { set, errors };
};

/** Errors for linked products that do not exist. */
export const validateProductLinks = async (set, countProducts) => {
  const errors = {};
  for (const [field, ids] of Object.entries(set)) {
    if (!ids.length) continue;
    const found = await countProducts(ids);
    if (found !== ids.length)
      errors[field] = `${ids.length - found} linked product(s) not found`;
  }
  return errors;
};

/** Removes a deleted product from every other product's link lists. */
export const unlinkProductFromProducts = (Product, productId) =>
  Product.updateMany(
    {
      $or: PRODUCT_LINK_FIELDS.map((field) => ({ [field]: productId })),
    },
    {
      $pull: Object.fromEntries(
        PRODUCT_LINK_FIELDS.map((field) => [field, productId]),
      ),
    },
  );
