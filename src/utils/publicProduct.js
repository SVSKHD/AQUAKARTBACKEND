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
  return plain;
};

export const publicProducts = (products) =>
  Array.isArray(products) ? products.map(publicProduct) : products;
