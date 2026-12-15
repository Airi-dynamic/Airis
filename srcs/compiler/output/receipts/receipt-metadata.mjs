/** Compiler planning values are immutable between accepted generations. Keep
 * their bytes in named parts so a minimap transaction only writes its delta. */
import { outputManifestParts } from "../output-manifest.mjs";

const names = new WeakMap();
const frozen = new WeakSet();
const address = /^[a-f0-9]{64}\.json$/u;
const fields = ["inputs", "dependencyGraph", "navigationDelivery"];
// Object spreads keep this execution-only marker through derived transactions;
// JSON serialization omits it. A projection is never a full compiler checkpoint.
export const DERIVED_RECEIPT = Symbol("derived receipt projection");
export const DERIVED_DOCUMENT_IDS = Symbol("derived document identities");

function freeze(value) {
  if (!value || typeof value !== "object" || frozen.has(value)) return;
  // Output manifests have their own immutable-leaf contract. Enumerating a
  // composed manifest here would expand the entire shared navigation closure.
  if (outputManifestParts.has(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
  frozen.add(value);
}

export function metadataPartNames(owner) {
  const descriptor = owner?.metadataParts;
  if (descriptor === undefined) return [];
  if (descriptor?.version !== 1 || !descriptor.values || Array.isArray(descriptor.values))
    throw Error("invalid receipt metadata parts");
  const result = [];
  for (const [field, part] of Object.entries(descriptor.values)) {
    if (
      ![...fields, "docs"].includes(field) ||
      !part ||
      !address.test(part.name) ||
      !Array.isArray(part.dependencies)
    )
      throw Error("invalid receipt metadata part");
    for (const name of [part.name, ...part.dependencies]) {
      if (!address.test(name)) throw Error("invalid receipt metadata dependency");
      result.push(name);
    }
  }
  return result;
}

export async function joinReceiptMetadata(state, readPart, ownershipOnly) {
  if (ownershipOnly === "derived") {
    // Native products consume output ownership and stat evidence, not the
    // compiler's planning records. Keep every opaque dependency descriptor so
    // the next write still owns its complete original part closure.
    for (const owner of [state, ...Object.values(state.collections ?? {})]) {
      metadataPartNames(owner);
      for (const field of Object.keys(owner.metadataParts?.values ?? {}))
        if (Object.hasOwn(owner, field)) throw Error("duplicate receipt metadata field");
    }
    // Page selection consumes the exact authored-document catalog. Authenticate
    // that one encoded planning part, retaining only its IDs; its nested output
    // references and the other compiler metadata remain unexpanded.
    await Promise.all(
      Object.values(state.collections ?? {}).map(async (collection) => {
        const part = collection.metadataParts?.values.docs;
        if (part) collection[DERIVED_DOCUMENT_IDS] = Object.freeze(Object.keys(await readPart(part.name)));
      }),
    );
    state[DERIVED_RECEIPT] = true;
    return;
  }
  const join = async (owner, selected) => {
    if (!owner?.metadataParts) return;
    metadataPartNames(owner);
    const descriptor = owner.metadataParts;
    delete owner.metadataParts;
    await Promise.all(
      Object.entries(descriptor.values).map(async ([field, part]) => {
        if (!selected.includes(field)) return;
        if (Object.hasOwn(owner, field)) throw Error("duplicate receipt metadata field");
        const encoded = await readPart(part.name);
        // Document output descriptors are hydrated by the ordinary manifest
        // reader. Keep the authenticated serialized part separate from that view.
        const value =
          field === "docs"
            ? Object.fromEntries(Object.entries(encoded).map(([key, doc]) => [key, { ...doc }]))
            : encoded;
        owner[field] = value;
        if (field !== "docs") {
          freeze(value);
          names.set(value, { ...part, encoded });
        }
      }),
    );
  };
  await join(
    state,
    ownershipOnly === "inputs"
      ? ["inputs"]
      : ownershipOnly && ownershipOnly !== "publication"
        ? fields.filter((field) => field !== "navigationDelivery")
        : fields,
  );
  for (const collection of Object.values(state.collections ?? {}))
    await join(collection, !ownershipOnly || ownershipOnly === "publication" ? ["docs"] : []);
}

/** The supplied serialized document view already contains output-part
 * descriptors. Its transitive names remain explicit in the small root, so
 * receipt mirroring and retirement never need to open planning parts. */
export async function splitReceiptMetadata(state, persisted, writePart, documentDependencies) {
  // Derived readers left these fields in their serialized representation.
  // The shallow owner copies already retain descriptors and legacy inline
  // fields byte-for-byte; reading or splitting them would serve no consumer.
  if (state[DERIVED_RECEIPT]) return;
  const split = async (owner, copy, selected) => {
    const values = {};
    for (const field of selected) {
      const source = owner?.[field];
      if (!source || typeof source !== "object") continue;
      let known = names.get(source);
      if (!known) {
        freeze(source);
        const encoded = copy[field];
        known = {
          encoded,
          name: undefined,
          dependencies: field === "docs" ? [...documentDependencies(encoded)] : [],
        };
      }
      const name = await writePart(known.encoded, known.name);
      known = { ...known, name };
      names.set(source, known);
      delete copy[field];
      values[field] = { name, dependencies: known.dependencies };
    }
    if (Object.keys(values).length) copy.metadataParts = { version: 1, values };
  };
  await split(state, persisted, fields);
  for (const [id, collection] of Object.entries(state.collections ?? {}))
    await split(collection, persisted.collections[id], ["docs"]);
}
