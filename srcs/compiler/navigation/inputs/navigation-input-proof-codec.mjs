/** Deterministic producer-page and leaf format proofs, independent of native
 * semantic validity, presentation, project aliases and publication roots. */
import { digest } from "../../storage/content-identity.mjs";
import { restoreInputRecord } from "./navigation-input-codec.mjs";
import { readRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
export const INPUT_RECORD_PAGE = "owned-navigation-input-record-page";
export const PROVIDER_RECORD_ENCODING = "navigation-input-envelope/1";
/** Header version and row wire encoding are one contract. A v3 header with
 * missing tags must never be interpreted as legacy JSON by an audit tool. */
export function assertProviderCaptureFormat(capture, { versions = [1, 2, 3] } = {}) {
  if (!versions.includes(capture?.version) || !Array.isArray(capture.sections))
    throw Error("unsupported provider capture format");
  const names = new Set();
  for (const section of capture.sections) {
    if (
      !section ||
      typeof section.key !== "string" ||
      names.has(section.key) ||
      !["array", "object", "value"].includes(section.type) ||
      !Array.isArray(section.pages) ||
      !Number.isSafeInteger(section.records) ||
      section.records < 0
    )
      throw Error("invalid or duplicate provider capture section");
    names.add(section.key);
    if (
      capture.version === 3 &&
      section.pages.some((page) => page?.recordEncoding !== PROVIDER_RECORD_ENCODING)
    )
      throw Error("lossless provider omitted record encoding");
  }
}

const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const validRef = (v) => sha(v?.hash) && Number.isSafeInteger(v.bytes) && v.bytes > 0;
export const recordDescription = (text) => ({ hash: digest(text), bytes: Buffer.byteLength(text) });
export const inputSection = (section, type) =>
  section === "files"
    ? type === "object"
    : ["symbols", "occurrences", "hovers", "guides"].includes(section) && type === "array";
export function providerPageRef(page) {
  return page.encoding
    ? { encoding: page.encoding, hash: page.hash, plainHash: page.plainHash, bytes: page.bytes }
    : page.hash;
}
export async function decodeInputProviderPage(store, page) {
  const bytes = await readRawQueryBytes(store, providerPageRef(page));
  if (!bytes || bytes.length !== page.bytes) throw Error("provider capture page is missing or corrupt");
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows) || rows.length !== page.records) throw Error("invalid provider capture page");
  if (page.recordEncoding === undefined) return rows;
  if (page.recordEncoding !== PROVIDER_RECORD_ENCODING) throw Error("unknown provider record encoding");
  return rows.map(restoreInputRecord);
}
export function recordPageRecipe(section, type, page, verifier) {
  if (
    !inputSection(section, type) ||
    !validRef(page) ||
    !Number.isSafeInteger(page.records) ||
    page.records < 1
  )
    throw Error("invalid navigation provider page");
  const input = {
    section,
    type,
    page: {
      ref: providerPageRef(page),
      bytes: page.bytes,
      records: page.records,
      ...(page.recordEncoding ? { recordEncoding: page.recordEncoding } : {}),
    },
  };
  return {
    kind: INPUT_RECORD_PAGE,
    verifier,
    inputs: input,
    accept: (value) =>
      value?.schema === "NavigationInputRecordPage/1" &&
      Array.isArray(value.rows) &&
      value.rows.length === page.records &&
      value.rows.every(validRef),
  };
}
