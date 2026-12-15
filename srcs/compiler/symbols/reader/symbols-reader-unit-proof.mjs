/** Typed, closed native normalization units. These are build-only evidence;
 * raw opaque handles are retained for audit, never resumed in a live service. */
import { keyOf } from "../../storage/content-identity.mjs";
import { readRawQueryObject } from "../../storage/query/raw-query-codec.mjs";
import { readRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
import { RAW_OBJECT_ENCODING, readRawObjectHeader } from "../../storage/query/raw-query-object.mjs";
import { isDeferredRaw, deferredRawFromPages } from "../../reader/proofs/reader-raw-pages.mjs";
import path from "node:path";
export const READER_UNIT_KIND = "owned-native-reader-unit";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
export function validReaderUnitDescriptor(value, recipe) {
  return (
    value?.schema === "NativeReaderUnitDescriptor/1" &&
    value.recipe === keyOf(recipe) &&
    (typeof value.unit === "string" ? sha(value.unit) : sha(value.unit?.hash))
  );
}
export function validateReaderUnit(unit, recipe, { scrub = false, deferRaw = false } = {}) {
  if (
    unit?.schema !== "NativeReaderNormalizationUnit/1" ||
    unit.identity !== recipe.identity ||
    unit.protocolIdentity !== recipe.protocolIdentity ||
    unit.normalization !== recipe.normalization ||
    keyOf(unit.plan ?? null) !== keyOf(recipe.plan ?? null) ||
    unit.kind !== recipe.kind ||
    unit.name !== recipe.name ||
    !["workspace", "file"].includes(unit.kind) ||
    !(Array.isArray(unit.raw) || (deferRaw && isDeferredRaw(unit.raw))) ||
    !Array.isArray(unit.boundaries) ||
    !unit.hierarchy ||
    !unit.metrics ||
    ["queries", "notifications", "responseBytes", "hierarchyExpansions", "hierarchyTargets"].some(
      (k) => !count(unit.metrics[k]),
    ) ||
    unit.raw.length !== unit.metrics.queries + unit.metrics.notifications ||
    Object.keys(unit.hierarchy).length !== unit.metrics.hierarchyTargets ||
    unit.metrics.hierarchyExpansions > unit.metrics.hierarchyTargets
  )
    throw Error("incomplete native reader normalization unit");
  if (unit.kind === "workspace") {
    if (!unit.workspaceSymbols || unit.file || Object.keys(unit.hierarchy).length)
      throw Error("invalid workspace normalization unit");
  } else if (
    unit.file?.context !== unit.identity ||
    !sha(unit.file.sourceHash) ||
    unit.workspaceSymbols ||
    !Object.hasOwn(unit, "diagnosticBoundary")
  )
    throw Error("invalid file normalization unit");
  for (const [id, node] of Object.entries(unit.hierarchy))
    if (!sha(id) || node?.id !== id || node.queryOrigin !== unit.name)
      throw Error("native reader unit crossed its main-file issuer");
  const inspect = (value) => {
    if (!value || typeof value !== "object") return;
    if (value.status === "failed") throw Error("failed normalization cannot become a completed unit");
    for (const item of Object.values(value)) inspect(item);
  };
  for (const value of [unit.file, unit.workspaceSymbols, unit.hierarchy, unit.boundaries]) inspect(value);
  if (scrub) {
    if (!Array.isArray(unit.raw)) throw Error("reader unit scrub requires materialized evidence");
    const bytes = unit.raw.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0);
    if (
      bytes !== unit.metrics.responseBytes ||
      unit.raw.filter((row) => row.method !== "textDocument/publishDiagnostics").length !==
        unit.metrics.queries
    )
      throw Error("native reader unit work counters differ from retained raw records");
  }
  return unit;
}
export async function readReaderUnit(store, descriptor, recipe, options) {
  if (!validReaderUnitDescriptor(descriptor, recipe)) throw Error("native reader unit recipe differs");
  if (options?.deferRaw && descriptor.unit?.encoding === RAW_OBJECT_ENCODING) {
    if (
      options.scrub ||
      typeof options.owner !== "string" ||
      path.resolve(options.owner, "navigation-owned-v1") !== store.directory
    )
      throw Error("invalid deferred raw owner or scrub mode");
    const { base, arrays } = await readRawObjectHeader(
      { get: (hash) => store.read("objects", hash) },
      descriptor.unit,
      readRawQueryBytes,
    );
    if (arrays.length !== 1 || arrays[0].name !== "raw")
      throw Error("native unit has no exact raw page field");
    return validateReaderUnit(
      {
        ...base,
        raw: deferredRawFromPages(options.owner, { records: arrays[0].records, pages: arrays[0].pages }),
      },
      recipe,
      options,
    );
  }
  return validateReaderUnit(
    await readRawQueryObject({ get: (hash) => store.read("objects", hash) }, descriptor.unit),
    recipe,
    options,
  );
}
