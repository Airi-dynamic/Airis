import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { outputManifestParts } from "../../output/output-manifest.mjs";

const identities = new WeakMap();
const sharedIdentities = new WeakMap();
const visible = (name) => !name.split("/").some((part) => part.startsWith("."));

/** Public ownership only: retention, quality and execution receipts are not
 * delivered bytes. Immutable leaves are observed once, including after a
 * changed parent reuses their existing CAS partitions. */
export function publicationOutputsIdentity(outputs) {
  if (!outputs) return digest("[]");
  const parts = outputManifestParts.get(outputs);
  const immutable = Boolean(parts) || Object.isFrozen(outputs),
    known = immutable && identities.get(outputs);
  if (known) return known;
  const value = parts
    ? keyOf("publication-output-parts/1", parts.map(publicationOutputsIdentity).sort())
    : digest(
        canonical(
          Object.entries(outputs)
            .filter(([name]) => visible(name))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ),
      );
  if (immutable) identities.set(outputs, value);
  return value;
}

export function withPublicationOutputsIdentity(owner, previous) {
  if (owner.publicationOutputsIdentity && owner.outputs === previous?.outputs) return owner;
  const identity = publicationOutputsIdentity(owner.outputs);
  return owner.publicationOutputsIdentity === identity
    ? owner
    : { ...owner, publicationOutputsIdentity: identity };
}

/** A collection may contribute shared assets outside its own directory. Its
 * page edits must not invalidate that shared delivery scope. */
export function publicationSharedOutputsIdentity(outputs, collection) {
  const parts = outputManifestParts.get(outputs),
    immutable = Boolean(parts) || Object.isFrozen(outputs);
  const known = immutable && sharedIdentities.get(outputs)?.get(collection);
  if (known) return known;
  const empty = digest("[]");
  const children = parts
    ?.map((part) => publicationSharedOutputsIdentity(part, collection))
    .filter((identity) => identity !== empty);
  const identity = parts
    ? children.length
      ? keyOf("publication-shared-output-parts/1", children.sort())
      : empty
    : digest(
        canonical(
          Object.entries(outputs)
            .filter(([name]) => visible(name) && !name.startsWith(collection + "/"))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ),
      );
  if (immutable) {
    let values = sharedIdentities.get(outputs);
    if (!values) sharedIdentities.set(outputs, (values = new Map()));
    values.set(collection, identity);
  }
  return identity;
}

export function publicationReceiptIdentities(receipt, previous) {
  let root = withPublicationOutputsIdentity(receipt.root, previous?.root);
  const controls = Object.fromEntries(
    [".publication.json", ".input-retention.json"]
      .filter((name) => root.outputs[name])
      .map((name) => [name, root.outputs[name]]),
  );
  if (canonical(root.controlOutputs) !== canonical(controls)) root = { ...root, controlOutputs: controls };
  let collections = receipt.collections;
  for (const [name, owner] of Object.entries(collections ?? {})) {
    let next = withPublicationOutputsIdentity(owner, previous?.collections?.[name]);
    if (!next.publicationSharedOutputsIdentity || owner.outputs !== previous?.collections?.[name]?.outputs) {
      const identity = publicationSharedOutputsIdentity(owner.outputs, name);
      if (identity !== next.publicationSharedOutputsIdentity)
        next = { ...next, publicationSharedOutputsIdentity: identity };
    }
    if (next !== owner) {
      if (collections === receipt.collections) collections = { ...collections };
      collections[name] = next;
    }
  }
  return root === receipt.root && collections === receipt.collections
    ? receipt
    : { ...receipt, root, collections };
}
