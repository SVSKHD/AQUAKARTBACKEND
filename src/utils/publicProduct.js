import { publicAr } from "../services/productAr/view.js";

// Fields of AquaProduct that only staff may see. dpPrice is the dealer
// (purchase) price: public catalogue responses must never include it.
export const STAFF_ONLY_PRODUCT_FIELDS = ["dpPrice"];

const toPlain = (product) => {
  if (!product || typeof product !== "object") return product;
  if (typeof product.toJSON === "function") return product.toJSON();
  return { ...product };
};

// One product (Mongoose document or plain object) without staff-only fields.
export const publicProduct = (product) => {
  const plain = toPlain(product);
  if (!plain || typeof plain !== "object") return plain;
  for (const field of STAFF_ONLY_PRODUCT_FIELDS) delete plain[field];
  // Loaded only where a page shows AR; replaced by its public view, and only
  // when AR is approved and switched on.
  if (plain.arModel !== undefined) {
    const ar = publicAr(plain.arModel);
    delete plain.arModel;
    if (ar) plain.ar = ar;
  }
  return plain;
};

export const publicProducts = (products) =>
  Array.isArray(products) ? products.map(publicProduct) : products;
