import path from "node:path";
import { outputPath } from "./output-path.mjs";
import { digest, keyOf } from "../storage/content-identity.mjs";

/** Producers return verified content addresses, not directories to rediscover.
 * Equal shared resources may be merged; two different owners cannot silently
 * overwrite one logical output. No filesystem walk is needed to compose a DAG. */
export function mergeOutputManifests(...manifests) {
  for (const manifest of manifests) validateManifest(manifest);
  // A resident build merges a collection's ~10^5 unchanged entries on every
  // edit; copying the first (largest) manifest wholesale halves that cost.
  const result = { ...manifests[0] };
  for (const manifest of manifests.slice(1))
    for (const relative of Object.keys(manifest)) {
      const hash = manifest[relative];
      if (!Object.hasOwn(result, relative)) {
        if (relative === "__proto__")
          Object.defineProperty(result, relative, {
            value: hash,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        else result[relative] = hash;
      } else if (result[relative] !== hash) throw Error(`conflicting artifact owners: ${relative}`);
    }
  return result;
}

// A frozen manifest cannot change after it has been checked once.
const validManifests = new WeakSet();
function validateManifest(manifest) {
  if (validManifests.has(manifest)) return;
  for (const relative of Object.keys(manifest)) {
    const hash = manifest[relative];
    outputPath("/compiler-output", relative);
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error(`invalid artifact digest: ${relative}`);
  }
  if (Object.isFrozen(manifest)) validManifests.add(manifest);
}

export function placeOutputManifest(outputs, pageRelative) {
  outputPath("/compiler-output", pageRelative);
  const directory = path.posix.dirname(pageRelative);
  return mergeOutputManifests(
    Object.fromEntries(
      Object.entries(outputs).map(([relative, hash]) => {
        outputPath("/compiler-output", relative);
        return [directory === "." ? relative : `${directory}/${relative}`, hash];
      }),
    ),
  );
}

/** Select only content-addressed payloads owned by this page's previously
 * committed output receipt. The caller must first verify that generation;
 * this function deliberately cannot manufacture trust from a file name. */
export function selectCommittedPagePayloads(outputs, pageRelative) {
  outputPath("/compiler-output", pageRelative);
  const directory = path.posix.dirname(pageRelative);
  const prefix = directory === "." ? "" : `${directory}/`;
  const selected = {};
  for (const [file, hash] of Object.entries(outputs ?? {})) {
    if (!file.startsWith(prefix)) continue;
    const relative = file.slice(prefix.length);
    if (!/^(?:content-shards|toc-ranges|search-seeds)\/[a-f0-9]{64}\.bin$/.test(relative)) continue;
    if (relative.endsWith(`/${hash}.bin`)) selected[relative] = hash;
  }
  return selected;
}

// Immutable leaf identities prove unchanged ownership pairs once, rather than
// re-expanding the shared symbol closure for every new collection receipt.
export const outputManifestParts = new WeakMap();
const verifiedPartDigests = new WeakMap();
const manifestDigests = new WeakMap();
/** Called only after receipt IO has verified the content-named JSON bytes. */
export function rememberVerifiedOutputPart(part, hash) {
  if (!Object.isFrozen(part) || !/^[a-f0-9]{64}$/u.test(hash)) throw Error("invalid verified output part");
  verifiedPartDigests.set(part, hash);
}
/** A Merkle identity of the proven immutable ownership leaves. The same
 * representation has a stable digest without expanding 400k shared entries.
 * Different partition/order representations may miss reuse, never collide
 * merely because somebody copied an old aggregate label. */
export function outputManifestDigest(manifest) {
  const parts = outputManifestParts.get(manifest);
  if (parts) {
    let known = manifestDigests.get(manifest);
    if (!known)
      manifestDigests.set(
        manifest,
        (known = keyOf("output-manifest-merkle/1", parts.map(outputManifestDigest).sort())),
      );
    return known;
  }
  validateManifest(manifest);
  const immutable = Object.isFrozen(manifest);
  let known = immutable && (verifiedPartDigests.get(manifest) ?? manifestDigests.get(manifest));
  if (!known) {
    known = digest(JSON.stringify(manifest));
    if (immutable) manifestDigests.set(manifest, known);
  }
  return known;
}
const manifestRecords = new WeakMap();
/** Explicit bulk consumers can use the ordinary frozen record, avoiding a
 * proxy trap for every one of ~10^5 entries after materialization. */
export const outputManifestRecord = (manifest) => manifestRecords.get(manifest)?.() ?? manifest;
/** Remove one producer's immutable claims without expanding the other
 * producers. Old inline receipts are normalized once at their first update. */
export function removeOutputManifestContribution(manifest, contribution) {
  const parts = outputManifestParts.get(manifest) ?? [manifest];
  const removed = outputManifestParts.get(contribution) ?? [contribution];
  const identities = new Set(removed);
  const kept = parts.filter((part) => !identities.has(part));
  const unknown = removed.filter((part) => !parts.includes(part));
  if (!unknown.length) return composeOutputManifests(...kept);
  const names = new Set(unknown.flatMap(keysOf));
  return composeOutputManifests(
    ...kept.map((part) => {
      const keys = keysOf(part);
      if (!keys.some((name) => names.has(name))) return part;
      return Object.freeze(
        Object.fromEntries(keys.filter((name) => !names.has(name)).map((name) => [name, part[name]])),
      );
    }),
  );
}
/** Enumerate immutable leaves without also allocating their merged record.
 * Composition has already proved overlapping owners carry the same digest. */
export function outputManifestEntries(manifest) {
  const parts = outputManifestParts.get(manifest);
  if (!parts) return Object.entries(manifest);
  const entries = [],
    seen = new Set();
  for (const part of parts)
    for (const name of keysOf(part))
      if (!seen.has(name)) {
        seen.add(name);
        entries.push([name, part[name]]);
      }
  return entries;
}
const leafKeys = new WeakMap();
const leafOwnership = new WeakMap();
const compatible = new WeakMap();
function keysOf(part) {
  let keys = leafKeys.get(part);
  if (!keys) leafKeys.set(part, (keys = Object.keys(part)));
  return keys;
}
function ownershipOf(part) {
  let known = leafOwnership.get(part);
  if (known) return known;
  const exceptions = [];
  let first, last;
  for (const name of keysOf(part)) {
    if (first === undefined || name < first) first = name;
    if (last === undefined || name > last) last = name;
    const basename = name.slice(name.lastIndexOf("/") + 1);
    // The fixed first 64 characters select exactly one digest for a name.
    // Manifest validation checked the actual value; matching that digest is
    // an ownership equality proof, not evidence about any filesystem bytes.
    if (basename.length < 66 || basename[64] !== "." || basename.slice(0, 64) !== part[name])
      exceptions.push(name);
  }
  let length = 0;
  while (length < (first?.length ?? 0) && first[length] === last[length]) length++;
  known = { first, last, exceptions, prefix: first?.slice(0, length) ?? "" };
  leafOwnership.set(part, known);
  return known;
}
function proveCompatible(a, b) {
  if (a === b || compatible.get(a)?.has(b)) return;
  const left = ownershipOf(a),
    right = ownershipOf(b);
  // These proofs hold for every owner. Do not retain a quadratic pair table
  // for content-addressed or disjoint leaves merely to remember them again.
  if (
    (!left.exceptions.length && !right.exceptions.length) ||
    left.first === undefined ||
    right.first === undefined ||
    left.last < right.first ||
    right.last < left.first
  )
    return;
  const [small, large] = keysOf(a).length <= keysOf(b).length ? [a, b] : [b, a];
  if (left.exceptions.length + right.exceptions.length < keysOf(small).length) {
    // A conflict can only involve an exceptional claim on at least one side:
    // two claims derived from the same filename necessarily have equal hash.
    for (const [claims, other, names] of [
      [a, b, left.exceptions],
      [b, a, right.exceptions],
    ])
      for (const name of names)
        if (Object.hasOwn(other, name) && claims[name] !== other[name])
          throw Error("conflicting artifact owners: " + name);
  } else
    for (const name of keysOf(small))
      if (Object.hasOwn(large, name) && small[name] !== large[name])
        throw Error("conflicting artifact owners: " + name);
  let seen = compatible.get(a);
  if (!seen) compatible.set(a, (seen = new WeakSet()));
  seen.add(b);
  seen = compatible.get(b);
  if (!seen) compatible.set(b, (seen = new WeakSet()));
  seen.add(a);
}

/** Property lookup and membership consume immutable leaves directly. Full
 * enumeration, JSON serialization and freeze introspection materialize the
 * ordinary frozen compatibility record only when explicitly requested. */
export function composeOutputManifests(...manifests) {
  const verifiedLeaves = new Set();
  const parts = [
    ...new Set(
      manifests.flatMap(
        (part) =>
          outputManifestParts.get(part) ?? [
            validManifests.has(part) || Object.isFrozen(part) ? part : Object.freeze({ ...part }),
          ],
      ),
    ),
  ].filter((part) => {
    // Independently hydrated references to the same authenticated JSON bytes
    // are one immutable ownership leaf, regardless of their object identity.
    const hash = verifiedPartDigests.get(part);
    if (!hash) return true;
    if (verifiedLeaves.has(hash)) return false;
    verifiedLeaves.add(hash);
    return true;
  });
  for (const part of parts) validateManifest(part);
  // Validated content-addressed leaves are mutually compatible as a whole.
  // Compare only pairs involving an exceptional claim, retaining the original
  // pair order for conflicts without enumerating the quadratic pure-CA set.
  const exceptional = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (ownershipOf(part).exceptions.length) {
      for (let j = 0; j < i; j++) proveCompatible(part, parts[j]);
      exceptional.push(part);
    } else for (const previous of exceptional) proveCompatible(part, previous);
  }
  const target = {};
  let complete = false;
  const materialize = () => {
    if (!complete) {
      for (const part of parts)
        for (const name of keysOf(part))
          if (!Object.hasOwn(target, name)) {
            if (name === "__proto__")
              Object.defineProperty(target, name, {
                value: part[name],
                enumerable: true,
                writable: true,
                configurable: true,
              });
            else target[name] = part[name];
          }
      Object.freeze(target);
      complete = true;
    }
    return target;
  };
  // A leaf's actual first/last key prove the longest prefix shared by all its
  // names. A query visits only matching prefixes, without expanding a global
  // name inventory or presuming any producer's partition naming convention.
  let byPrefix;
  const owner = (name) => {
    if (typeof name !== "string") return undefined;
    if (!byPrefix) {
      byPrefix = { owners: [], children: new Map() };
      for (const part of parts) {
        let node = byPrefix;
        const prefix = ownershipOf(part).prefix;
        for (let index = 0; index < prefix.length; index++) {
          const character = prefix[index];
          let next = node.children.get(character);
          if (!next) node.children.set(character, (next = { owners: [], children: new Map() }));
          node = next;
        }
        node.owners.push(part);
      }
    }
    let node = byPrefix,
      index = 0;
    while (node) {
      const found = node.owners.find((part) => Object.hasOwn(part, name));
      if (found) return found;
      node = node.children.get(name[index++]);
    }
    return undefined;
  };
  const output = new Proxy(target, {
    get(_target, name, receiver) {
      if (complete) return Reflect.get(target, name, receiver);
      const part = owner(name);
      return part ? part[name] : Reflect.get(target, name, receiver);
    },
    has(_target, name) {
      return complete ? Reflect.has(target, name) : Boolean(owner(name)) || Reflect.has(target, name);
    },
    getOwnPropertyDescriptor(_target, name) {
      if (complete) return Reflect.getOwnPropertyDescriptor(target, name);
      const part = owner(name);
      return part ? { value: part[name], enumerable: true, writable: false, configurable: true } : undefined;
    },
    ownKeys() {
      return Reflect.ownKeys(materialize());
    },
    isExtensible() {
      materialize();
      return false;
    },
    preventExtensions() {
      materialize();
      return true;
    },
    defineProperty(_target, name, descriptor) {
      if (!complete) throw TypeError("immutable output manifest");
      return Reflect.defineProperty(target, name, descriptor);
    },
    set() {
      throw TypeError("immutable output manifest");
    },
    deleteProperty() {
      throw TypeError("immutable output manifest");
    },
    setPrototypeOf() {
      throw TypeError("immutable output manifest");
    },
  });
  outputManifestParts.set(output, Object.freeze(parts));
  outputManifestParts.set(target, parts);
  manifestRecords.set(output, materialize);
  validManifests.add(output);
  return output;
}
