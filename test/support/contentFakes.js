import { randomBytes } from "node:crypto";
import {
  ENCRYPTION_KEY_NAME,
  createAquaEnvStore,
  encryptValue,
} from "../../src/services/aquaEnv.js";
import { createContentSettings } from "../../src/content/settings.js";

// In-memory stand-ins for content automation tests: an AquaEnv model, the
// real (encrypting) aqua-env store on top of it, and the settings service.

export const fakeAquaEnvModel = (initial = []) => {
  const docs = initial.map((d) => ({ ...d }));
  const q = (value) => ({
    lean: async () => structuredClone(value),
    sort: () =>
      q(value && [...value].sort((a, b) => a.key.localeCompare(b.key))),
    select: () => q(value),
  });
  return {
    docs,
    find: () => q(docs),
    findOne: ({ key }) => q(docs.find((d) => d.key === key) ?? null),
    findOneAndUpdate: ({ key }, { $set, $setOnInsert }) => {
      let doc = docs.find((d) => d.key === key);
      if (!doc) {
        doc = { secret: true, description: "", ...$setOnInsert };
        docs.push(doc);
      }
      Object.assign(doc, $set, { updatedAt: new Date() });
      return q(doc);
    },
    findOneAndDelete: ({ key }) => {
      const index = docs.findIndex((d) => d.key === key);
      return q(index < 0 ? null : docs.splice(index, 1)[0]);
    },
  };
};

export const makeSettings = ({ initial = [], clock } = {}) => {
  const hexKey = randomBytes(32).toString("hex");
  const env = { [ENCRYPTION_KEY_NAME]: hexKey };
  const model = fakeAquaEnvModel(initial);
  const store = createAquaEnvStore({ model, env });
  const time = clock || { now: 1_000_000 };
  const settings = createContentSettings({
    model,
    store,
    env,
    now: () => time.now,
  });
  const storeRaw = (key, plain, extra = {}) =>
    model.docs.push({
      key,
      value: encryptValue(key, plain, Buffer.from(hexKey, "hex")),
      secret: true,
      description: "",
      ...extra,
    });
  return { settings, model, store, env, time, storeRaw };
};
