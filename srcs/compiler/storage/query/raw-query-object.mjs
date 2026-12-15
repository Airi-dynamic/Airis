/** A Merkle object with ordered, paged array fields. Storage only: no semantic
 * result or successful proof is implied by writing a manifest. */
import { digest } from "../content-identity.mjs";
export const RAW_OBJECT_ENCODING = "raw-query-object/1";
const LIMIT = 1024 * 2 ** 20,
  MANIFEST_LIMIT = 16 * 2 ** 20;
/** A referenced CAS object is absent: the record that names it is a cache miss
 * (callers recompute), never proof. Corrupt bytes stay a hard error. */
export const missingRawQueryObject = (message, hash) =>
  Object.assign(Error(message), { code: "ENOENT", cacheReason: "missing-object", hash });
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
export function validateRawObjectManifest(value) {
  const referenced = value?.schema === "RawQueryObject/2";
  if (
    !["RawQueryObject/1", "RawQueryObject/2"].includes(value?.schema) ||
    !value.base ||
    typeof value.base !== "object" ||
    Array.isArray(value.base) ||
    !Array.isArray(value.arrays) ||
    !value.arrays.length ||
    value.arrays.length > 128 ||
    Object.keys(value).sort().join() !== "arrays,base,schema"
  )
    throw Error("invalid composed raw object manifest");
  if (
    referenced &&
    (!count(value.base.bytes) ||
      value.base.bytes < 2 ||
      value.base.bytes > LIMIT ||
      Object.keys(value.base).sort().join() !== "bytes,ref" ||
      !storageReference(value.base.ref, value.base.bytes))
  )
    throw Error("invalid composed raw base reference");
  const names = new Set();
  let total = referenced ? value.base.bytes : Buffer.byteLength(JSON.stringify(value.base));
  for (const array of value.arrays) {
    if (
      typeof array?.name !== "string" ||
      !array.name.length ||
      array.name.length > 128 ||
      ["__proto__", "constructor", "prototype"].includes(array.name) ||
      names.has(array.name) ||
      (!referenced && Object.hasOwn(value.base, array.name)) ||
      !count(array.records) ||
      !Array.isArray(array.pages) ||
      Object.keys(array).sort().join() !== "name,pages,records"
    )
      throw Error("invalid composed raw array field");
    names.add(array.name);
    let records = 0;
    total += Buffer.byteLength(JSON.stringify(array.name)) + 4;
    for (const page of array.pages) {
      const ref = page?.ref;
      if (
        !count(page?.records) ||
        page.records < 1 ||
        !count(page.bytes) ||
        page.bytes < 2 ||
        page.bytes > LIMIT ||
        Object.keys(page).sort().join() !== "bytes,records,ref" ||
        !storageReference(ref, page.bytes)
      )
        throw Error("invalid composed raw array page");
      records += page.records;
      total += page.bytes + 1;
    }
    if (records !== array.records) throw Error("composed raw array count differs");
  }
  if (total > LIMIT) throw Error("composed raw object expansion budget exceeded");
  return value;
}
function storageReference(ref, bytes) {
  return typeof ref === "string"
    ? sha(ref)
    : ref &&
        ["gzip", "raw-query-pages/1"].includes(ref.encoding) &&
        sha(ref.hash) &&
        sha(ref.plainHash) &&
        ref.bytes === bytes;
}
export async function putRawObjectComposition(store, base, arrays, { storeBase } = {}) {
  // Own input before yielding; children are authenticated when actually read.
  let bytes = Buffer.from(JSON.stringify({ schema: "RawQueryObject/1", base, arrays }));
  const owned = validateRawObjectManifest(JSON.parse(bytes));
  if (storeBase) {
    const baseBytes = Buffer.from(JSON.stringify(owned.base));
    const ref = await storeBase(baseBytes);
    bytes = Buffer.from(
      JSON.stringify({
        schema: "RawQueryObject/2",
        base: { ref, bytes: baseBytes.length },
        arrays: owned.arrays,
      }),
    );
  }
  if (bytes.length > MANIFEST_LIMIT) throw Error("composed raw manifest budget exceeded");
  validateRawObjectManifest(JSON.parse(bytes));
  return { encoding: RAW_OBJECT_ENCODING, hash: await store.put(bytes) };
}
export async function readRawObjectHeader(store, ref, readPage) {
  if (
    ref?.encoding !== RAW_OBJECT_ENCODING ||
    !sha(ref.hash) ||
    Object.keys(ref).sort().join() !== "encoding,hash"
  )
    throw Error("invalid composed raw reference");
  const bytes = await store.get(ref.hash);
  if (!bytes) throw missingRawQueryObject("missing composed raw manifest", ref.hash);
  if (bytes.length > MANIFEST_LIMIT || digest(bytes) !== ref.hash)
    throw Error("corrupt composed raw manifest");
  const manifest = validateRawObjectManifest(JSON.parse(bytes));
  let base = manifest.base;
  if (manifest.schema === "RawQueryObject/2") {
    const bytes = await readPage(store, base.ref);
    if (bytes.length !== base.bytes) throw Error("composed raw base byte count differs");
    base = JSON.parse(bytes);
  }
  if (
    !base ||
    typeof base !== "object" ||
    Array.isArray(base) ||
    manifest.arrays.some((array) => Object.hasOwn(base, array.name))
  )
    throw Error("composed raw base collides with array fields");
  return { base, arrays: manifest.arrays };
}
export async function readRawObjectComposition(store, ref, readPage) {
  const { base: result, arrays } = await readRawObjectHeader(store, ref, readPage);
  for (const array of arrays) {
    const rows = [];
    for (const page of array.pages) {
      const bytes = await readPage(store, page.ref);
      if (bytes.length !== page.bytes) throw Error("composed raw page byte count differs");
      const values = JSON.parse(bytes);
      if (!Array.isArray(values) || values.length !== page.records)
        throw Error("composed raw page record count differs");
      for (const value of values) rows.push(value);
    }
    Object.defineProperty(result, array.name, {
      value: rows,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}
