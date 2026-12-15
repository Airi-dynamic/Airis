/** Bounded physical transport for unchanged native DOM and image payloads. */
import { digest } from "../../storage/content-identity.mjs";
import { validNativeMinimapProduct } from "../delivery/minimap-native-product.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { recordSemanticObject } from "../../storage/storage-observation.mjs";
import { pageMinimapTiles } from "../delivery/minimap-tile-directory.mjs";
import { NativeMinimapRangePublisher } from "../delivery/minimap-native-range.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import {
  MINIMAP_FRAGMENT_PACK_FORMAT,
  MINIMAP_FRAGMENT_PACK_MAX_RAW,
  MINIMAP_FRAGMENT_PACK_TARGET_RAW,
  minimapFragmentLocation,
  minimapFragmentProfileStreams,
} from "../../../src/shared/minimap/minimap-fragment-pack.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const file = (hash) => "reading-map/" + hash + ".bin";
export function decodeMinimapFragmentPackState(value) {
  if (
    value?.version !== 1 ||
    ![MINIMAP_FRAGMENT_PACK_FORMAT, "airi-minimap-fragment-pack/1"].includes(value.format) ||
    !hash(value.recipe) ||
    !hash(value.producer) ||
    typeof value.pageName !== "string" ||
    !Array.isArray(value.packs)
  )
    return null;
  const members = new Set(),
    packs = new Set();
  try {
    for (const pack of value.packs) {
      if (!hash(pack.hash) || packs.has(pack.hash) || !Array.isArray(pack.members) || !pack.members.length)
        return null;
      packs.add(pack.hash);
      let end = 0;
      for (const row of pack.members) {
        if (!hash(row.digest) || members.has(row.digest)) return null;
        const location = minimapFragmentLocation({ pack: pack.hash, offset: row.offset, bytes: row.bytes });
        if (location.offset !== end) return null;
        members.add(row.digest);
        end = location.offset + Math.ceil(location.bytes / 3) * 3;
      }
      if (end !== pack.rawBytes || end > MINIMAP_FRAGMENT_PACK_MAX_RAW) return null;
    }
  } catch {
    return null;
  }
  return value;
}
export async function readMinimapFragmentPackState(store, product, { producer, pageName } = {}) {
  if (!validNativeMinimapProduct(product) || !hash(product.fragmentPackState)) return null;
  const raw = await store.get(product.fragmentPackState);
  if (!raw || digest(raw) !== product.fragmentPackState) return null;
  let value;
  try {
    value = decodeMinimapFragmentPackState(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return value &&
    (!producer || value.producer === producer) &&
    (pageName === undefined || value.pageName === pageName)
    ? value
    : null;
}
function layout(product) {
  const marker = /<script\b(?=[^>]*\bid=["']reading-live-layout["'])[^>]*>/u.exec(product.append);
  if (!marker) throw Error("Missing native layout for packed delivery");
  const from = marker.index + marker[0].length,
    to = product.append.indexOf("</script>", from);
  if (to < 0) throw Error("Truncated native layout for packed delivery");
  const value = JSON.parse(product.append.slice(from, to));
  if (value?.version !== 1 || !Array.isArray(value.profiles)) throw Error("Invalid native packed layout");
  return { value, from, to };
}
function nativeDirectories(profile) {
  return [
    ...(profile.rowDirectory ? [{ owner: profile, field: "rowDirectory" }] : []),
    ...(profile.overviews ?? [])
      .filter((level) => level.tileDirectory)
      .map((owner) => ({ owner, field: "tileDirectory" })),
    ...Object.values(profile.sidebars ?? {}).flatMap((sidebar) =>
      (sidebar.overviews ?? [])
        .filter((level) => level.tileDirectory)
        .map((owner) => ({ owner, field: "tileDirectory" })),
    ),
  ];
}
function fragmentStreams(profiles, publisher, resources, signal) {
  return profiles.flatMap((profile) => [
    ...minimapFragmentProfileStreams(profile).map(
      (rows) =>
        async function* () {
          yield* rows;
        },
    ),
    ...nativeDirectories(profile).map(
      ({ owner, field }) =>
        async function* () {
          for await (const { value } of logicalRangeRows(
            owner[field],
            async (ref) => {
              const page = await publisher.read(ref);
              // These locator pages are rewritten after physical grouping. They
              // must not keep unreachable raw payload addresses in the publication.
              if (!ref.inline) resources.delete(ref.file);
              return page;
            },
            { signal },
          ))
            if (value.digest) yield value;
        },
    ),
  ]);
}
/** A kept pack has no unreachable member. Removed/private bytes never travel
 * merely because another current row once shared their physical container. */
export async function packNativeMinimapFragments({
  store,
  product,
  reference,
  previousProduct,
  producer,
  recipe,
  pageName = "",
  resources,
  signal,
}) {
  const parsed = layout(product),
    refs = new Map(),
    rawOutputs = new Set(resources),
    reader = new NativeMinimapRangePublisher(store, () => {}, signal),
    streams = fragmentStreams(parsed.value.profiles, reader, rawOutputs, signal);
  for (const stream of streams)
    for await (const ref of stream()) {
      if (!hash(ref?.digest) || ref.file !== file(ref.digest) || ref.location || !rawOutputs.has(ref.file))
        throw Error("Invalid raw native payload reference");
      if (!refs.has(ref.digest)) refs.set(ref.digest, ref);
    }
  const current = new Set(refs.keys()),
    locations = new Map(),
    outputs = new Map(),
    packs = [];
  // Resources outside these typed native surfaces retain their direct path.
  for (const name of rawOutputs)
    if (!current.has(/^reading-map\/([a-f0-9]{64})\.bin$/u.exec(name)?.[1])) {
      const match = /^reading-map\/([a-f0-9]{64})\.bin$/u.exec(name);
      if (!match) throw Error("Invalid direct native resource");
      outputs.set(name, match[1]);
    }
  // A physical pack is a dictionary of authenticated logical payload hashes.
  // Current membership, rather than the old visual producer, owns retention.
  const previous = await readMinimapFragmentPackState(store, previousProduct, { pageName });
  if (previous)
    for (const pack of previous.packs) {
      signal?.throwIfAborted();
      if (
        !pack.members.every((row) => current.has(row.digest)) ||
        !(await store.has(pack.hash, 16 + 4 * Math.ceil(pack.rawBytes / 3)))
      )
        continue;
      packs.push(pack);
      outputs.set(file(pack.hash), pack.hash);
      for (const row of pack.members)
        locations.set(row.digest, { pack: pack.hash, offset: row.offset, bytes: row.bytes });
    }
  const retainedDigests = new Set(locations.keys()),
    retained = locations.size;
  let produced = 0,
    sourceBytes = 0,
    direct = 0;
  let raw = [],
    members = [],
    bytes = 0;
  const flush = async () => {
    if (!members.length) return;
    signal?.throwIfAborted();
    const payload = wrapPayload(Buffer.concat(raw, bytes)),
      packHash = await store.put(payload);
    const pack = { hash: packHash, rawBytes: bytes, members };
    packs.push(pack);
    outputs.set(file(packHash), packHash);
    for (const row of members)
      locations.set(row.digest, { pack: packHash, offset: row.offset, bytes: row.bytes });
    raw = [];
    members = [];
    bytes = 0;
    produced++;
  };
  const fresh = new Set(current);
  for (const key of locations.keys()) fresh.delete(key);
  const directRefs = new Set();
  // Count-bounded read-ahead reuses the already generated compressed payloads.
  // No extra per-record stat or size API. An indivisible oversized legacy
  // payload has the same direct fallback; this is not a 256 KiB heap limit.
  let pending = [];
  const consume = async () => {
    if (!pending.length) return;
    signal?.throwIfAborted();
    const group = pending;
    pending = [];
    const settled = await Promise.allSettled(group.map((ref) => store.get(ref.digest)));
    const failed = settled.find((row) => row.status === "rejected");
    if (failed) throw failed.reason;
    for (let i = 0; i < group.length; i++) {
      signal?.throwIfAborted();
      const ref = group[i],
        payload = settled[i].value;
      if (!payload) throw Error("Missing native payload for packing: " + ref.digest);
      sourceBytes += payload.length;
      let body;
      try {
        body = unwrapPayload(payload);
      } catch {
        body = null;
      }
      // Generic/oversize legacy envelopes retain their exact existing transport.
      if (
        !body ||
        !wrapPayload(body).equals(payload) ||
        Math.ceil(body.length / 3) * 3 > MINIMAP_FRAGMENT_PACK_MAX_RAW
      ) {
        await flush();
        directRefs.add(ref.digest);
        outputs.set(file(ref.digest), ref.digest);
        direct++;
        continue;
      }
      const length = Math.ceil(body.length / 3) * 3;
      if (bytes + length > MINIMAP_FRAGMENT_PACK_MAX_RAW) await flush();
      members.push({ digest: ref.digest, offset: bytes, bytes: body.length });
      raw.push(body);
      if (length > body.length) raw.push(Buffer.alloc(length - body.length));
      bytes += length;
      if (bytes >= MINIMAP_FRAGMENT_PACK_TARGET_RAW) await flush();
    }
  };
  for (const stream of streams) {
    for await (const ref of stream()) {
      signal?.throwIfAborted();
      // Retained complete packs are stable grouping boundaries. A repeated
      // reference first queued in this run neither rereads nor flushes a pack.
      if (retainedDigests.has(ref.digest)) {
        await consume();
        await flush();
        continue;
      }
      if (!fresh.has(ref.digest)) continue;
      fresh.delete(ref.digest);
      pending.push(ref);
      if (pending.length === 16) await consume();
    }
    await consume();
    await flush();
  }
  if (fresh.size) throw Error("Native packing omitted current resources");
  // One hash per profile pack; rows and image tiles keep only three integers.
  // Logical payload digest, placement and geometry are unchanged.
  const indexedPacks = parsed.value.profiles.some((profile) => Array.isArray(profile.rows));
  for (const profile of parsed.value.profiles) {
    const publisher = new NativeMinimapRangePublisher(store, (file, hash) => outputs.set(file, hash), signal),
      relocate = (ref) => {
        if (!ref.digest || directRefs.has(ref.digest)) return ref;
        const location = locations.get(ref.digest);
        if (!location) throw Error("Missing packed native location");
        const { file: _file, ...value } = ref;
        return { ...value, location };
      };
    // Direct DOM rows can already carry paged body/sidebar tile locators.
    // Rewrite every typed directory before dropping its original raw objects.
    for (const { owner, field } of nativeDirectories(profile))
      owner[field] = await publisher.copy(owner[field], undefined, relocate);
    if (profile.rowDirectory) {
      // Paged records carry the existing complete typed locator, avoiding a
      // selected-profile-wide array of physical pack hashes in the browser.
      if (indexedPacks) profile.fragmentPacks = [];
      else delete profile.fragmentPacks;
      continue;
    }
    const indices = new Map();
    profile.fragmentPacks = [];
    for (const stream of minimapFragmentProfileStreams(profile))
      for (const ref of stream) {
        if (directRefs.has(ref.digest)) continue;
        const location = locations.get(ref.digest);
        if (!location) throw Error("Missing packed native location");
        let index = indices.get(location.pack);
        if (index === undefined) {
          index = profile.fragmentPacks.length;
          indices.set(location.pack, index);
          profile.fragmentPacks.push(location.pack);
        }
        delete ref.file;
        ref.location = [index, location.offset, location.bytes];
      }
  }
  if (indexedPacks) parsed.value.fragmentPayloadFormat = MINIMAP_FRAGMENT_PACK_FORMAT;
  else delete parsed.value.fragmentPayloadFormat;
  await pageMinimapTiles(parsed.value.profiles, store, outputs, signal);
  const append =
    product.append.slice(0, parsed.from) +
    JSON.stringify(parsed.value).replaceAll("<", "\\u003c") +
    product.append.slice(parsed.to);
  const state = { version: 1, format: MINIMAP_FRAGMENT_PACK_FORMAT, recipe, producer, pageName, packs };
  const fragmentPackState = await store.put(JSON.stringify(state));
  const result = { ...reference, append: await store.put(append), fragmentPackState };
  return {
    product: { append, prepend: product.prepend },
    reference: result,
    resources: [...outputs.keys()],
    work: {
      packRecords: current.size,
      packRetainedRecords: retained,
      packsProduced: produced,
      packsRetained: packs.length - produced,
      packSourceBytes: sourceBytes,
      directRecords: direct,
    },
  };
}

/** Read a previous product's logical resources from authenticated packs during
 * production and repacking. Returned buffers are owned snapshots; no loose CAS
 * file is extracted merely to answer a membership check or consume a record.
 * Original readers open packs and direct resources, so fallback cannot recurse. */
export async function withMinimapFragmentRecovery({ session, previousProduct, pageName = "", signal }, run) {
  const store = session.store;
  // These bytes satisfy only exact digest reads. Reusing a complete visual
  // product still requires its current producer in the delivery restore path.
  const state = await readMinimapFragmentPackState(store, previousProduct, { pageName });
  if (!state) return run(session);
  const entries = new Map();
  for (const pack of state.packs)
    for (const [index, row] of pack.members.entries()) entries.set(row.digest, { pack, row, index });
  const read = store.get.bind(store),
    has = store.has.bind(store),
    packPending = new Map(),
    packs = new Map(),
    operations = new Set();
  const maximumBytes = 8 * 1024 ** 2,
    charge = (value) => value.raw.byteLength + value.verified.byteLength;
  let active = true,
    held = 0;
  const tracked = (operation) => {
    if (!active) throw Error("Native packed resource scope has finished");
    const pending = operation();
    operations.add(pending);
    pending.then(
      () => operations.delete(pending),
      () => operations.delete(pending),
    );
    return pending;
  };
  const readPack = async (pack) => {
    const cached = packs.get(pack.hash);
    if (cached) {
      packs.delete(pack.hash);
      packs.set(pack.hash, cached);
      return cached;
    }
    if (packPending.has(pack.hash)) return packPending.get(pack.hash);
    const operation = (async () => {
      const bytes = await read(pack.hash);
      if (!bytes) return null;
      let raw;
      try {
        raw = unwrapPayload(bytes);
      } catch {
        return null;
      }
      if (
        digest(bytes) !== pack.hash ||
        raw.length !== pack.rawBytes ||
        raw.length > MINIMAP_FRAGMENT_PACK_MAX_RAW ||
        !wrapPayload(raw).equals(bytes)
      )
        return null;
      const value = { raw, verified: new Uint8Array(Math.ceil(pack.members.length / 8)) },
        bytesHeld = charge(value);
      // One indivisible read can exceed the retention budget, but never stays
      // resident in this LRU. Account for the actual raw buffer and proof bits.
      if (active && bytesHeld <= maximumBytes) {
        packs.set(pack.hash, value);
        held += bytesHeld;
        while (held > maximumBytes && packs.size) {
          const [key, old] = packs.entries().next().value;
          packs.delete(key);
          held -= charge(old);
        }
      }
      return value;
    })();
    packPending.set(pack.hash, operation);
    try {
      return await operation;
    } finally {
      if (packPending.get(pack.hash) === operation) packPending.delete(pack.hash);
    }
  };
  const packed = async (key, { content = true, expectedBytes } = {}) => {
    if (!active || !entries.has(key)) return null;
    signal?.throwIfAborted();
    const { pack, row, index } = entries.get(key),
      value = await readPack(pack);
    signal?.throwIfAborted();
    if (!active || !value || row.offset + row.bytes > value.raw.length) return null;
    if (expectedBytes !== undefined && 16 + 4 * Math.ceil(row.bytes / 3) !== expectedBytes) return null;
    const byte = index >>> 3,
      bit = 1 << (index & 7),
      verified = !!(value.verified[byte] & bit);
    let bytes;
    if (content || !verified) {
      bytes = wrapPayload(value.raw.subarray(row.offset, row.offset + row.bytes));
      if (!verified) {
        if (digest(bytes) !== key) return null;
        value.verified[byte] |= bit;
      }
    }
    // This read depends on the actual physical pack, not an absent loose path.
    // The caller's existing reader lease protects it through final publication;
    // each consuming storage scope observes that same immutable dependency.
    recordSemanticObject(store.root, pack.hash);
    return content ? bytes : true;
  };
  const reads = {
    get: (key) => tracked(async () => (await packed(key)) ?? read(key)),
    has: (key, expectedBytes) =>
      tracked(async () => {
        if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0))
          throw Error("invalid expected content length");
        return (await packed(key, { content: false, expectedBytes })) ?? has(key, expectedBytes);
      }),
  };
  if (typeof store.getAuthenticated === "function") {
    const original = store.getAuthenticated.bind(store);
    reads.getAuthenticated = (key) => tracked(async () => (await packed(key)) ?? original(key));
  }
  // Never mutate a pooled session/store. Independent pages on non-Linux hosts
  // can share the original owner concurrently; only this invocation sees reads.
  const scopedStore = new Proxy(store, {
    get(target, key) {
      if (Object.hasOwn(reads, key)) return reads[key];
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const scopedSession = new Proxy(session, {
    get(target, key) {
      if (key === "store") return scopedStore;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    return await run(scopedSession);
  } finally {
    active = false;
    try {
      await Promise.allSettled([...operations, ...packPending.values()]);
    } finally {
      operations.clear();
      packPending.clear();
      packs.clear();
      entries.clear();
      held = 0;
    }
  }
}
