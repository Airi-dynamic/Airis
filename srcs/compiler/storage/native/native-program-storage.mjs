import { gunzipSync } from "node:zlib";
import { digest } from "../content-identity.mjs";
import { IndexTree } from "../../index/index-tree.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import {
  logicalAddressIndexValid,
  logicalAddressLimitsFor,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { PAYLOAD_PACK_MAX_RAW, payloadPackReference } from "../../../src/shared/wire/payload-pack.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const unavailable = () =>
  Object.assign(Error("Native program storage is unavailable"), {
    code: "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
  });

export function nativeProgramStorageValid(storage, body) {
  return (
    storage?.version === 1 &&
    storage.format === "native-program-storage/1" &&
    storage.program === body &&
    hash(storage.logical) &&
    logicalAddressIndexValid(storage.index) &&
    storage.index.kind === "payload" &&
    logicalRangeRefValid(storage.physical)
  );
}

/** One open native program owns a small byte cache. Integrity belongs to both
 * the container and the requested original member; no pathname or has proof
 * is manufactured for a packed logical object. */
export function nativeProgramStore(store, reference, signal) {
  const storage = reference.storage;
  if (!storage) return store;
  if (!nativeProgramStorageValid(storage, reference.body)) throw unavailable();
  const pages = new Map(),
    packs = new Map(),
    retain = (cache, key, bytes, count) => {
      cache.delete(key);
      cache.set(key, bytes);
      while (cache.size > count) cache.delete(cache.keys().next().value);
      return bytes;
    },
    index = new IndexTree(
      {
        get: async (hash) => {
          signal?.throwIfAborted();
          let bytes = pages.get(hash);
          if (!bytes) {
            const payload = await store.get(hash);
            if (!payload || digest(payload) !== hash) throw unavailable();
            bytes = retain(pages, hash, gunzipSync(unwrapPayload(payload)), 8);
          }
          return bytes;
        },
      },
      logicalAddressLimitsFor(storage.index.root),
    ),
    get = async (hash, authenticated = false) => {
      signal?.throwIfAborted();
      const direct = () =>
        authenticated ? (store.getAuthenticated?.(hash) ?? store.get(hash)) : store.get(hash);
      if (hash === reference.body) return direct();
      const key = digest(hash),
        address = (await index.getMany(storage.index.root, [key])).get(key);
      if (address === undefined) return direct();
      const location = payloadPackReference(address)?.location;
      if (!location) throw unavailable();
      let bytes = packs.get(location.pack);
      if (!bytes) {
        const payload = await store.get(location.pack);
        if (!payload || digest(payload) !== location.pack) throw unavailable();
        bytes = unwrapPayload(payload);
        if (bytes.length > PAYLOAD_PACK_MAX_RAW) throw unavailable();
        retain(packs, location.pack, bytes, 2);
      }
      if (location.offset + location.bytes > bytes.length) throw unavailable();
      const value = Buffer.from(bytes.subarray(location.offset, location.offset + location.bytes));
      if (digest(value) !== hash) throw unavailable();
      signal?.throwIfAborted();
      return value;
    };
  return {
    root: store.root,
    get,
    getAuthenticated: (hash) => get(hash, true),
    put: (...args) => store.put(...args),
  };
}
