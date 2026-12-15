/** Recover disposable loose navigation objects from this build's retained
 * direct-record delivery. The caller owns both stores' reader leases and must
 * establish the delivery baseline before using its roots to skip a closure. */
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { digest } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { NavigationCodecGraph } from "../records/navigation-codec.mjs";
import { installNavigationRecoveryProvider } from "./navigation-recovery-access.mjs";
import { validateRef, navigationResourceRefs } from "../navigation-protocol.mjs";
import {
  navigationRecordCatalogTree,
  navigationRecordImplementation,
} from "../records/navigation-record-plan.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  NAVIGATION_RECORD_PROTOCOL,
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  NAVIGATION_RECORD_MAX_WIRE_BYTES,
  decodeNavigationRecord,
  navigationRecordLocation,
} from "../../../src/shared/navigation/navigation-record-codec.mjs";

const expand = promisify(gunzip),
  scopes = new Map(),
  referenceScopes = new Set();
const hashPattern = /^[a-f0-9]{64}$/u;
const equal = (a, b) => a.hash === b.hash && a.data === b.data && a.bytes === b.bytes;
const activeScopes = (cache) => [...(scopes.get(path.resolve(cache)) ?? [])].filter((scope) => scope.active);
const currentDelivery = (delivery) =>
  delivery?.version === 2 &&
  delivery.format === NAVIGATION_RECORD_PROTOCOL &&
  delivery.implementation === navigationRecordImplementation() &&
  delivery.collectionRoots &&
  delivery.checkpoint?.version === 2 &&
  delivery.checkpoint.groups;
function recoveryReference(input) {
  if (
    !input ||
    Object.keys(input).sort().join() !== "cache,hash,outputRoot,storeRoot" ||
    !hashPattern.test(input.hash) ||
    ![input.cache, input.storeRoot].every((value) => typeof value === "string" && path.isAbsolute(value)) ||
    (input.outputRoot !== null &&
      (typeof input.outputRoot !== "string" || !path.isAbsolute(input.outputRoot)))
  )
    throw Error("invalid navigation recovery reference");
  if (path.resolve(input.cache) === path.resolve(input.storeRoot))
    throw Error("navigation recovery reference source must differ from its symbol store");
  return Object.freeze({ ...input });
}
function registerScope(scope, aliases) {
  for (const key of aliases) {
    let owners = scopes.get(key);
    if (!owners) scopes.set(key, (owners = new Set()));
    owners.add(scope);
  }
  if (scope.reference) referenceScopes.add(scope);
  return () => {
    scope.active = false;
    referenceScopes.delete(scope);
    for (const key of aliases) {
      const owners = scopes.get(key);
      owners?.delete(scope);
      if (!owners?.size) scopes.delete(key);
    }
  };
}

/** One content-addressed body per build, then only this small capability crosses
 * worker boundaries. Catalog members are never expanded during preparation. */
export async function createNavigationRecoveryReference({ cache, store, delivery, outputRoot }) {
  if (!currentDelivery(delivery)) return null;
  const projected = {
    version: delivery.version,
    format: delivery.format,
    implementation: delivery.implementation,
    collectionRoots: delivery.collectionRoots,
    checkpoint: {
      version: 2,
      groups: Object.fromEntries(
        Object.entries(delivery.checkpoint.groups).map(([key, group]) => [
          key,
          {
            checkpoint: {
              implementation: group.checkpoint.implementation,
              catalog: group.checkpoint.catalog,
              outputs: group.checkpoint.outputs,
            },
          },
        ]),
      ),
    },
  };
  const binding = {
    cache: path.resolve(cache),
    storeRoot: path.resolve(store.root),
    outputRoot: outputRoot ?? null,
  };
  const body = Buffer.from(JSON.stringify({ version: 1, ...binding, delivery: projected }));
  const hash = await store.put(body);
  if (hash !== digest(body)) throw Error("navigation recovery reference identity mismatch");
  return recoveryReference({ ...binding, hash });
}

/** Forward the invocation's small capability even before its first raw miss,
 * including when a worker dispatches nested artifact tasks. */
export function currentNavigationRecoveryReference() {
  for (const scope of [...referenceScopes].reverse()) if (scope.active) return scope.reference;
  return null;
}

/** A worker registers only the small capability. Complete delivery metadata
 * is decoded on its first actual missing-object request, never for a raw hit. */
export function installNavigationRecoveryReference(input) {
  if (input == null) return async () => {};
  const reference = recoveryReference(input);
  let initializing, release;
  const initialize = () =>
    (initializing ??= (async () => {
      const store = new ContentStore(reference.storeRoot),
        bytes = await store.get(reference.hash);
      if (!bytes || digest(bytes) !== reference.hash) throw Error("missing navigation recovery reference");
      const body = JSON.parse(bytes);
      if (
        body.version !== 1 ||
        body.cache !== reference.cache ||
        body.storeRoot !== reference.storeRoot ||
        body.outputRoot !== reference.outputRoot ||
        !currentDelivery(body.delivery)
      )
        throw Error("navigation recovery reference binding mismatch");
      release = await installNavigationRecovery({
        cache: reference.cache,
        store,
        delivery: body.delivery,
        outputRoot: reference.outputRoot ?? undefined,
        reference,
      });
    })());
  const scope = {
    active: true,
    pending: new Map(),
    reference,
    referenceOnly: true,
    async recover(hash) {
      await initialize();
      return recoverNavigationObject(reference.cache, hash, { skipReference: true });
    },
  };
  const unregister = registerScope(scope, new Set([path.resolve(reference.cache)]));
  let disposing;
  return () =>
    (disposing ??= (async () => {
      unregister();
      await Promise.allSettled([...scope.pending.values()]);
      await release?.();
      scope.pending.clear();
    })());
}

/** A missing/corrupt recovery source is a normal miss. The original semantic
 * reader keeps responsibility for reporting failure or reconstructing inputs. */
export async function recoverNavigationObject(cache, hash, { skipReference = false } = {}) {
  if (!hashPattern.test(hash)) return null;
  for (const scope of activeScopes(cache).reverse()) {
    if (!scope.active || (skipReference && scope.referenceOnly)) continue;
    let pending = scope.pending.get(hash);
    if (!pending) {
      pending = scope.recover(hash).catch(() => null);
      scope.pending.set(hash, pending);
    }
    try {
      const bytes = await pending;
      if (bytes) return bytes;
    } finally {
      if (scope.pending.get(hash) === pending) scope.pending.delete(hash);
    }
  }
  return null;
}

/** Only suggest owned files for this exact delivery root. The closure
 * reader authenticates both the pack and each requested envelope afresh. */
export function retainedEnvelopePacks(cache, root) {
  for (const scope of activeScopes(cache).reverse()) {
    const packs = scope.envelopePacks?.(root);
    if (packs?.length) return packs;
  }
  return [];
}

/** Install only for this invocation. The source store must be physically
 * distinct from the symbol store, so catalog/pack reads cannot recurse into
 * their own missing-object recovery. Disposal closes admission before draining. */
export async function installNavigationRecovery({ cache, store, delivery, outputRoot, reference }) {
  if (!currentDelivery(delivery)) return async () => {};
  if (!store || typeof store.get !== "function" || typeof store.root !== "string")
    throw Error("navigation recovery requires an independent artifact store");
  const alias = path.resolve(cache),
    physical = await realpath(alias);
  if ((await realpath(store.root)) === physical)
    throw Error("navigation recovery source must differ from its symbol store");
  if (outputRoot !== undefined && (typeof outputRoot !== "string" || !path.isAbsolute(outputRoot)))
    throw Error("navigation recovery output must be an absolute path");
  const roots = new Map();
  for (const refs of Object.values(delivery.collectionRoots)) {
    if (!Array.isArray(refs)) throw Error("invalid retained navigation roots");
    for (const input of refs) {
      const ref = { ...validateRef(input) },
        before = roots.get(ref.hash);
      if (before && !equal(before, ref)) throw Error("conflicting retained navigation root");
      roots.set(ref.hash, ref);
    }
  }
  // Capture just the catalog descriptors and public output identities. Never
  // enumerate all members to install a fallback for a one-paragraph edit.
  const checkpoints = Object.values(delivery.checkpoint.groups).map((group) => {
    const checkpoint = group?.checkpoint;
    if (
      checkpoint?.implementation !== navigationRecordImplementation() ||
      !checkpoint.catalog ||
      !checkpoint.outputs ||
      Array.isArray(checkpoint.outputs)
    )
      throw Error("invalid retained navigation recovery catalog");
    return {
      owners: new Set(group.owners),
      catalog: structuredClone(checkpoint.catalog),
      outputs: { ...checkpoint.outputs },
    };
  });
  const tree = navigationRecordCatalogTree(store),
    codec = new NavigationCodecGraph(alias);
  const packs = new Map(),
    packInflight = new Map(),
    packBudget = 32 * 2 ** 20;
  let packBytes = 0;
  const authenticatePack = (bytes, hash) => {
    if (!bytes || bytes.length > NAVIGATION_RECORD_MAX_WIRE_BYTES || digest(bytes) !== hash)
      throw Error("navigation recovery pack identity mismatch");
    const raw = unwrapPayload(bytes);
    if (raw.length > NAVIGATION_RECORD_MAX_PACK_BYTES || !wrapPayload(raw).equals(bytes))
      throw Error("navigation recovery pack encoding mismatch");
    return raw;
  };
  const readPack = async (hash) => {
    const known = packs.get(hash);
    if (known) {
      packs.delete(hash);
      packs.set(hash, known);
      return known;
    }
    const pending = packInflight.get(hash);
    if (pending) return pending;
    const work = (async () => {
      let raw;
      try {
        raw = authenticatePack(await store.get(hash), hash);
      } catch (error) {
        if (!outputRoot) throw error;
        raw = authenticatePack(await readFile(path.join(outputRoot, "symbol-records", hash + ".js")), hash);
      }
      // These are authenticated owned byte snapshots, private to this invocation;
      // no returned value exposes a mutable view of the retained pack.
      if (!packs.has(hash)) {
        packs.set(hash, raw);
        packBytes += raw.length;
      }
      while (packBytes > packBudget && packs.size) {
        const [key, value] = packs.entries().next().value;
        packs.delete(key);
        packBytes -= value.length;
      }
      return raw;
    })();
    packInflight.set(hash, work);
    try {
      return await work;
    } finally {
      if (packInflight.get(hash) === work) packInflight.delete(hash);
    }
  };
  const scope = {
    active: true,
    pending: new Map(),
    reference: reference ? recoveryReference(reference) : null,
    envelopePacks(root) {
      if (!roots.has(root.hash) || !equal(roots.get(root.hash), root) || typeof store.file !== "function")
        return [];
      // Shared roots can belong to an aggregate collection as well as their
      // own project. Choose the smallest complete set of owned packs.
      let best;
      for (const [owner, refs] of Object.entries(delivery.collectionRoots)) {
        if (!refs.some((ref) => ref.hash === root.hash)) continue;
        const hashes = new Set();
        for (const checkpoint of checkpoints) {
          if (!checkpoint.owners.has(owner)) continue;
          for (const [name, hash] of Object.entries(checkpoint.outputs))
            if (hashPattern.test(hash) && name === "symbol-records/" + hash + ".js") hashes.add(hash);
        }
        if (!best || hashes.size < best.size) best = hashes;
      }
      return [...(best ?? [])].map((hash) => ({
        hash,
        file: store.file(hash),
        output: outputRoot && path.join(outputRoot, "symbol-records", hash + ".js"),
      }));
    },
    async recover(hash) {
      for (const checkpoint of checkpoints) {
        const row = (await tree.getMany(checkpoint.catalog, [hash])).get(hash);
        if (!row) continue;
        const ref = validateRef(row.ref);
        if (ref.hash !== hash) throw Error("navigation recovery catalog identity mismatch");
        const location = navigationRecordLocation(row.location);
        if (checkpoint.outputs["symbol-records/" + location.pack + ".js"] !== location.pack)
          throw Error("navigation recovery pack is outside retained ownership");
        const pack = await readPack(location.pack);
        if (location.offset + location.bytes > pack.length)
          throw Error("truncated navigation recovery record");
        const raw = pack.subarray(location.offset, location.offset + location.bytes);
        if (digest(raw) !== location.hash) throw Error("navigation recovery record identity mismatch");
        const record = decodeNavigationRecord(raw, location.pack);
        for (const child of record.children)
          if (child.pack === location.pack && child.offset + child.bytes > location.offset)
            throw Error("navigation recovery local link is not backward");
        const payload = wrapPayload(record.gzip);
        if (digest(payload) !== hash) throw Error("navigation recovery semantic envelope mismatch");
        const bytes = await expand(record.gzip, { maxOutputLength: ref.bytes });
        if (bytes.length !== ref.bytes || digest(bytes) !== ref.data)
          throw Error("navigation recovery semantic payload mismatch");
        const edges = navigationResourceRefs(codec.decode(bytes));
        if (edges.length !== record.children.length)
          throw Error("navigation recovery sidecar edge count mismatch");
        return payload;
      }
      return null;
    },
  };
  const unregister = registerScope(scope, new Set([alias, physical]));
  let disposing;
  return () =>
    (disposing ??= (async () => {
      unregister();
      await Promise.allSettled([...scope.pending.values()]);
      await Promise.allSettled([...packInflight.values()]);
      scope.pending.clear();
      packInflight.clear();
      packs.clear();
      packBytes = 0;
    })());
}

installNavigationRecoveryProvider(recoverNavigationObject);
