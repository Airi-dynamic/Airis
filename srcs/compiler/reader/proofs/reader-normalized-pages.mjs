/** Immutable normalized producer pages. These remain ordinary capture pages,
 * not another publication format or a resumable language-server handle. */
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { putRawQueryBytes, readRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
import { importOwnedPageGroups } from "./reader-owned-raw.mjs";
const retained = new WeakMap(),
  frozen = new WeakSet();
export function freezeNormalized(value) {
  if (!value || typeof value !== "object" || frozen.has(value)) return value;
  for (const child of Object.values(value)) freezeNormalized(child);
  Object.freeze(value);
  frozen.add(value);
  return value;
}
export const normalizedRows = (value, type) =>
  type === "array" ? value : type === "object" ? Object.entries(value) : [value];
export async function packNormalizedSection(store, value, type) {
  const records = normalizedRows(value, type),
    pages = [];
  let rows = [],
    bytes = 2;
  async function flush() {
    if (!rows.length) return;
    const text = "[" + rows.join(",") + "]";
    pages.push({
      ref: await putRawQueryBytes(store, text),
      bytes: Buffer.byteLength(text),
      records: rows.length,
    });
    rows = [];
    bytes = 2;
  }
  for (const row of records) {
    const text = canonical(row),
      size = Buffer.byteLength(text);
    if (rows.length && (rows.length >= 128 || bytes + size + 1 > 1024 ** 2)) await flush();
    rows.push(text);
    bytes += size + 1;
  }
  await flush();
  return { type, records: records.length, pages };
}
export function validNormalizedSection(section, type) {
  const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
  return (
    section?.type === type &&
    Number.isSafeInteger(section.records) &&
    section.records >= 0 &&
    Array.isArray(section.pages) &&
    section.pages.every(
      (page) =>
        Number.isSafeInteger(page.bytes) &&
        page.bytes >= 2 &&
        Number.isSafeInteger(page.records) &&
        page.records >= 1 &&
        page.records <= 128 &&
        (typeof page.ref === "string"
          ? sha(page.ref)
          : ["gzip", "raw-query-pages/1"].includes(page.ref?.encoding) &&
            sha(page.ref.hash) &&
            sha(page.ref.plainHash) &&
            page.ref.bytes === page.bytes),
    ) &&
    section.pages.reduce((n, page) => n + page.records, 0) === section.records
  );
}
export async function readNormalizedSection(store, section, type) {
  if (!validNormalizedSection(section, type)) throw Error("invalid retained normalized section");
  const rows = [];
  for (const page of section.pages) {
    const bytes = await readRawQueryBytes(store, page.ref);
    if (bytes.length !== page.bytes) throw Error("normalized page bytes differ");
    const value = JSON.parse(bytes);
    if (!Array.isArray(value) || value.length !== page.records) throw Error("normalized page count differs");
    rows.push(...value);
  }
  if (type === "array") return rows;
  if (type === "value") {
    if (rows.length !== 1) throw Error("normalized scalar count differs");
    return rows[0];
  }
  const keys = new Set();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || keys.has(row[0]))
      throw Error("invalid normalized object rows");
    keys.add(row[0]);
  }
  return Object.fromEntries(rows);
}
/** Register only after a completed proof and exact ordered producer assembly.
 * Clone/replacement objects cannot inherit this private ownership record. */
export function retainNormalizedSection(value, type, groups) {
  const records = type === "array" ? value.length : type === "object" ? Object.keys(value).length : 1;
  if (
    groups.some((g) => !validNormalizedSection(g.description, type)) ||
    groups.reduce((n, g) => n + g.description.records, 0) !== records
  )
    throw Error("normalized producer pages differ from assembled count");
  freezeNormalized(value);
  const snapshot = structuredClone(groups);
  freezeNormalized(snapshot);
  retained.set(value, { type, records, groups: snapshot });
  return value;
}
export async function importRetainedNormalizedSection(store, value, type) {
  const known = value && typeof value === "object" ? retained.get(value) : null;
  if (!known) return null;
  if (known.type !== type) throw Error("normalized section type changed");
  return { type, records: known.records, pages: await importOwnedPageGroups(store, known.groups) };
}
export function assertNormalizedEquivalent(actual, expected) {
  if (keyOf(actual) !== keyOf(expected))
    throw Error("normalized projection differs from native facts and selection patch");
}
