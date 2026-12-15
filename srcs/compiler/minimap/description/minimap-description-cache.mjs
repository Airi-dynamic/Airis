/** A disposable index of small description evidence. Its mutable head is an
 * optimization hint, never a publication or semantic success certificate. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { IndexTree } from "../../index/index-tree.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { validMinimapResourceCssFacts } from "../delivery/minimap-cache-inputs.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const absent = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
export function validMinimapDescription(value) {
  return (
    value?.version === 1 &&
    hash(value.resourceKey) &&
    hash(value.content) &&
    validMinimapResourceCssFacts(value.css) &&
    Array.isArray(value.headings) &&
    value.headings.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 2 &&
        typeof row[0] === "string" &&
        (row[1] === null || hash(row[1])),
    ) &&
    (value.slots === null ||
      (Array.isArray(value.slots) && value.slots.every((slot) => Number.isSafeInteger(slot) && slot >= 0)))
  );
}
const unavailable = (error) =>
  error instanceof SyntaxError ||
  error.code === "ENOENT" ||
  (!error.code && /\bindex\b/iu.test(error.message));
export async function openMinimapDescriptionCache({ store, pageName, recipe, signal }) {
  if (!hash(recipe) || typeof pageName !== "string") throw Error("Invalid native description cache identity");
  const file = path.join(
    store.root,
    "snapshots",
    keyOf("minimap-description-cache/1", recipe, pageName) + ".json",
  );
  let root = null,
    previous = [],
    raw = await readFile(file, "utf8").catch(absent);
  if (raw !== null)
    try {
      const saved = JSON.parse(raw);
      if (
        saved.version === 1 &&
        saved.kind === "minimap-description-cache" &&
        saved.recipe === recipe &&
        Array.isArray(saved.keys) &&
        saved.keys.every(hash)
      ) {
        root = saved.tree;
        previous = saved.keys;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  const tree = new IndexTree(store, { inlineBytes: 4096 }),
    known = new Map(),
    changes = new Map(),
    active = new Set();
  const previousKeys = new Set(previous);
  let reset = false,
    reading = Promise.resolve();
  const discard = () => {
    root = null;
    previous = [];
    previousKeys.clear();
    known.clear();
    reset = true;
    for (const [key, value] of changes) known.set(key, value ?? null);
  };
  return {
    /** A prepared scene already visited these exact description keys. Retain
     * only their existing hints without reading the index or granting authority. */
    retain(keys) {
      signal?.throwIfAborted();
      for (const key of keys) {
        if (!hash(key)) throw Error("Invalid native description key");
        active.add(key);
      }
    },
    async getMany(keys) {
      signal?.throwIfAborted();
      keys = [...new Set(keys)];
      keys.forEach((key) => {
        if (!hash(key)) throw Error("Invalid native description key");
        active.add(key);
      });
      const read = reading.then(async () => {
        const missing = keys.filter((key) => !known.has(key));
        if (missing.length) {
          let rows;
          try {
            rows = await tree.getMany(root, missing);
          } catch (error) {
            if (!unavailable(error)) throw error;
            discard();
            rows = new Map();
          }
          for (const key of missing)
            if (!known.has(key)) {
              const row = rows.get(key);
              known.set(key, validMinimapDescription(row) ? row : null);
            }
        }
      });
      reading = read.catch(() => {});
      await read;
      return new Map(keys.map((key) => [key, known.get(key) ?? null]));
    },
    set(key, value) {
      if (!hash(key) || !validMinimapDescription(value)) throw Error("Invalid produced native description");
      active.add(key);
      known.set(key, value);
      changes.set(key, value);
    },
    invalidate(key) {
      known.set(key, null);
      changes.set(key, undefined);
    },
    async flush() {
      signal?.throwIfAborted();
      const edits = new Map(changes);
      for (const key of previous) if (!active.has(key)) edits.set(key, undefined);
      // Heads can race between independent compiler requests. Last-writer loss
      // costs future cache hits only: each row remains authenticated by its own
      // exact producer/input key, and a missing derived node is a normal miss.
      if (edits.size || reset) {
        try {
          root = (
            await tree.apply(
              root,
              [...edits].map(([key, value]) => (value === undefined ? [key] : [key, value])),
            )
          ).root;
        } catch (error) {
          if (!unavailable(error)) throw error;
          // An unread old leaf can disappear before this hint is rewritten. Only
          // retain already authenticated current rows; absent hints remain misses.
          root = (
            await tree.apply(
              null,
              [...known].filter(([key, value]) => active.has(key) && validMinimapDescription(value)),
            )
          ).root;
          previousKeys.clear();
          reset = true;
        }
      }
      const keys = [...active]
        .filter((key) => (known.has(key) ? validMinimapDescription(known.get(key)) : previousKeys.has(key)))
        .sort();
      if (edits.size || reset || canonical(keys) !== canonical(previous))
        await atomicWrite(
          file,
          canonical({ version: 1, kind: "minimap-description-cache", recipe, tree: root, keys }),
          { signal },
        );
      return { tree: root, entries: keys.length, changed: edits.size };
    },
  };
}
