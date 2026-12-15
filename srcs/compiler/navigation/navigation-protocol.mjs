/** Typed static navigation identities and edges; independent of storage, packing and presentation. */
import { hash, record } from "../symbols/symbols-contract.mjs";
export const NAV_ABI = "airi-navigation/4";
export const NAV_HOVER_ABI = "airi-navigation/7";
export const NAV_SCOPE_ABI = "airi-navigation/8";
export const NAV_FEATURE_ABI = "airi-navigation/9";
export const NAV_LEGACY_HOVER_ABI = "airi-navigation/6";
export const NAV_VARIANT_ABI = "airi-navigation/5";
export const NAV_RELATIONS = [
  "definitions",
  "declarations",
  "typeDefinitions",
  "implementations",
  "references",
];
export const NAV_LIMIT = 256 * 1024;
export function tableRefs(entries, mode) {
  if (!mode) return [];
  if (mode === true) return entries.map(([, ref]) => validateRef(ref));
  if (mode === "reader-records/1") return entries.map(([, value]) => readerRecordResource(value));
  if (mode === "symbol-records")
    return entries.flatMap(([, symbol]) => {
      if (symbol.tag !== "symbol-record") throw Error("invalid inline symbol record");
      return NAV_RELATIONS.map((action) => symbol[action])
        .filter((value) => !Array.isArray(value))
        .map(validateRef);
    });
  throw Error("unsupported navigation table resource schema");
}

export function readerRecordResource(value) {
  if (value?.abi !== "reader-record-ref/1") return validateRef(value);
  if (Object.keys(value).sort().join() !== "abi,key,page" || !/^\d{1,5}$/u.test(value.key))
    throw Error("invalid reader record reference");
  return validateRef(value.page);
}

export function validateRef(ref) {
  record(ref, "navigation reference");
  hash(ref.hash);
  hash(ref.data);
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > NAV_LIMIT)
    throw Error("invalid navigation byte budget");
  if (Object.keys(ref).sort().join() !== "bytes,data,hash")
    throw Error("unknown navigation reference fields");
  return ref;
}

export function readerAttachmentRefs(value) {
  if (value.readerFeatures === undefined) {
    if (value.abi === NAV_FEATURE_ABI) throw Error("reader navigation attachment is missing");
    return [];
  }
  const attachment = record(value.readerFeatures, "reader navigation attachment");
  if (value.abi !== NAV_FEATURE_ABI || Object.keys(attachment).sort().join() !== "index,root")
    throw Error("incompatible reader navigation attachment");
  return [validateRef(attachment.root), validateRef(attachment.index)];
}

/** Authenticate typed edges before a worker returns only the small edge list. */
export function navigationResourceRefs(value) {
  // References consist only of two fixed-width hex hashes and an integer.
  // Compare identities directly instead of canonicalizing each edge twice.
  const identities = (refs) =>
    new Set(
      refs.map((ref) => {
        validateRef(ref);
        return ref.hash + ":" + ref.data + ":" + ref.bytes;
      }),
    );
  // Prove declared graph edges agree with typed resource fields, not merely with outer JSON.
  const actual =
    value.kind === "table"
      ? value.entries
        ? tableRefs(value.entries, value.resources)
        : Object.values(value.children)
      : value.kind === "index"
        ? value.abi === NAV_VARIANT_ABI
          ? [
              value.files,
              ...(value.fileVariants ? [value.fileVariants] : []),
              ...(value.docComments ? [value.docComments] : []),
              ...Object.values(value.variants),
            ]
          : [
              value.files,
              value.symbols,
              value.guides,
              ...readerAttachmentRefs(value),
              ...(value.docComments ? [value.docComments] : []),
            ]
        : value.kind === "file"
          ? [value.windows, value.occurrences, ...(value.hovers ? [value.hovers] : [])]
          : value.kind === "symbol"
            ? [value.definitions, value.references]
            : value.kind === "excerpt"
              ? [value.index, value.lines]
              : value.kind === "window" ||
                  value.kind === "occurrences" ||
                  value.kind === "guide" ||
                  value.kind === "hover-code"
                ? []
                : value.kind === "hovers"
                  ? value.items.flatMap((item) =>
                      (item.blocks ?? []).flatMap((block) => (block.codeRef ? [block.codeRef] : [])),
                    )
                  : null;
  if (!actual) throw Error(`unknown navigation object kind ${value.kind}`);
  const declared = identities(value.refs),
    found = identities(actual);
  if (declared.size !== found.size || [...found].some((id) => !declared.has(id)))
    throw Error("navigation dependency closure is incomplete");
  return value.refs;
}
