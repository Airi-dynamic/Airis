/** Page-local physical containers for current logical article payloads. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { outputPath } from "../../output/output-path.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { ContentPayloadStaging } from "./content-payload-staging.mjs";
import { ContentPublicationBuffer } from "../content-publication-buffer.mjs";
import { storeLogicalRangeEntries } from "../../logical/storage/logical-range-store.mjs";
import { prepareContentPayloadDirectory } from "./content-payload-directory-product.mjs";
import { stagePayloadMountGroups } from "./content-payload-mount-staging.mjs";
import { preparePayloadMountGroups } from "./content-payload-mount-groups.mjs";
import { contentPayloadStartup, contentPayloadStartupMounts } from "./content-payload-startup.mjs";
import { contentPayloadDirectIndexes } from "./content-payload-direct-indexes.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { settledResults } from "../../execution/work-budget.mjs";
import { preparePayloadMountRows } from "./content-payload-mount-rows.mjs";
import { preparePayloadMountPlacements } from "./content-payload-mount-placements.mjs";
import { preparePayloadOwnership } from "./content-payload-ownership.mjs";
export {
  readContentPayloadPackState,
  decodeContentPayloadPackState,
  contentPackTrustedPayloads,
} from "./content-payload-state.mjs";
import {
  PAYLOAD_PACK_FORMAT,
  PAYLOAD_PACK_MAX_RAW,
  PAYLOAD_PACK_TARGET_RAW,
  payloadPackAddress,
} from "../../../src/shared/wire/payload-pack.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const file = (hash) => "content-shards/" + hash + ".bin";
const seedFile = (hash) => "search-seeds/" + hash + ".bin";
const packable = (name, hash) => name === file(hash) || name === seedFile(hash);
const packingPolicy = "shared-search-payloads/1";
const pageSearchRoot = (html) =>
  /<script\b(?=[^>]*\bid="airi-page-search")[^>]*\bdata-seed-file="search-seeds\/([a-f0-9]{64})\.bin"/u.exec(
    html,
  )?.[1];
const markers =
  /<div\b(?=[^>]*\bdata-shard(?:\s|=|>))[^>]*\bdata-shard-file="(content-shards\/([a-f0-9]{64})\.bin)"[^>]*>/gu;
function startupReferences(html) {
  const references = new Set(),
    visit = (value) => {
      if (!value || typeof value !== "object") return;
      if (hash(value.ref)) references.add(value.ref);
      if (hash(value.digest) && value.file === file(value.digest)) references.add(value.digest);
      for (const child of Object.values(value)) visit(child);
    };
  // Only references already visible in the page's bounded entry manifests.
  // No external node, body or range is opened to construct this bootstrap.
  for (const match of html.matchAll(
    /<script\b[^>]*\bid="(?:airi-logical-document|airi-logical-outline)"[^>]*>([\s\S]*?)<\/script>/gu,
  )) {
    const manifest = JSON.parse(match[1]);
    // The native document root keeps its backwards-readable standalone body.
    // Its direct resource is already owned; opening it needs neither directory.
    if (manifest.nativeWindow === 1 && hash(manifest.root)) references.add(manifest.root);
    visit(manifest);
  }
  const seed = pageSearchRoot(html);
  if (seed) references.add(seed);
  return references;
}

export async function packContentPayloads(options) {
  const staging = await ContentPayloadStaging.open(options.store, options.signal);
  try {
    return await packStagedContentPayloads(options, staging);
  } finally {
    await staging.dispose();
  }
}

async function packStagedContentPayloads(
  {
    progress,
    store,
    html,
    payloads,
    page,
    previous,
    physicalOutputs,
    committedOutputRoot,
    mountGroups,
    readingScopes,
    contentRoot,
    flowRoot,
    textLayoutRoot,
    readingImplementation,
    reading,
    session,
    previousSemantic,
    completedSemantic,
    layout,
    signal,
  },
  refs,
) {
  progress?.current(page, "核对资源目录与归属");
  const entries = () =>
    typeof payloads.entries === "function" ? payloads.entries() : Object.entries(payloads);
  // The committed output tree is a second, independent copy of every payload
  // the previous generation published. When the CAS lost an object that the
  // previous receipt still names (cache wipe, receipt recovered from the
  // output mirror), its committed file is re-admitted after its digest proves
  // it is exactly that content address. Nothing is trusted by file name alone.
  const committedDirectory =
    committedOutputRoot && typeof page === "string" && !path.isAbsolute(page)
      ? path.posix.dirname(page.split(path.sep).join("/"))
      : null;
  let committedRecovered = 0;
  const recoverCommitted = async (hash) => {
    if (committedDirectory === null) return null;
    for (const kind of ["content-shards", "search-seeds", "toc-ranges"]) {
      const relative =
        (committedDirectory === "." ? "" : committedDirectory + "/") + kind + "/" + hash + ".bin";
      let bytes;
      try {
        bytes = await readFile(outputPath(committedOutputRoot, relative));
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
        throw error;
      }
      if (digest(bytes) !== hash) continue;
      if ((await store.put(bytes)) !== hash) throw Error("Recovered committed payload changed: " + hash);
      committedRecovered++;
      return bytes;
    }
    return null;
  };
  const available = async (name, hash) =>
    physicalOutputs?.[name] === hash || (await store.has(hash)) || Boolean(await recoverCommitted(hash));
  const compactSmall = previous?.packingPolicy !== packingPolicy,
    seedRoot = pageSearchRoot(html),
    ownership = await preparePayloadOwnership({
      progress,
      store,
      database: refs.database,
      roots: payloads.roots,
      previous: previous?.ownership,
      signal,
    }),
    inherited = Boolean(ownership && previous?.ownership);
  if (inherited) refs.inherit(previous);
  const unowned = new Set();
  for (const match of html.matchAll(markers)) {
    const logical = match[2],
      expected = /\bdata-shard-digest="([a-f0-9]{64})"/u.exec(match[0])?.[1];
    if (logical !== expected) throw Error("Unowned article payload reference");
    unowned.add(logical);
    if (!ownership) refs.include(logical, physicalOutputs?.[match[1]] === logical);
  }
  // Logical hierarchy/range/address pages are normal article resources too.
  // Their immutable references remain logical; one paged directory supplies
  // physical placement without inserting a full transport table into HTML.
  const outputs = {};
  if (ownership) {
    if (inherited)
      for (const row of previous.directOutputs())
        if (!packable(row.file, row.hash)) outputs[row.file] = row.hash;
    for (const row of ownership.files()) {
      if (packable(row.file, row.hash)) {
        if (!row.count) refs.remove(row.hash);
        else if (!inherited || !row.previous)
          refs.include(row.hash, physicalOutputs?.[row.file] === row.hash, row.file === seedFile(row.hash));
      } else if (!row.count) delete outputs[row.file];
      else outputs[row.file] = row.hash;
    }
    for (const [name, body] of Object.entries(outputs))
      if (!(await available(name, body)))
        throw Object.assign(Error("Missing direct article payload: " + body), {
          code: "PAGE_PAYLOADS_UNAVAILABLE",
        });
    if (inherited) {
      refs.directIndexesComplete = true;
      for (const row of previous.directOutputs()) {
        if (!packable(row.file, row.hash) || !refs.resource(row.hash)) continue;
        // Earlier search seeds were standalone by filename, not because their
        // size required direct transport. Admit them to the same coarse packs.
        if (compactSmall && row.file === seedFile(row.hash) && !row.direct) continue;
        if (await available(row.file, row.hash)) {
          outputs[row.file] = row.hash;
          refs.restoreDirect(row.hash, row.bytes, row.direct);
        } else if (row.direct) refs.directIndexesComplete = false;
      }
    }
    for (const body of unowned) if (!refs.resource(body)) throw Error("Unowned article payload reference");
    unowned.clear();
  } else
    for await (const [name, body] of entries()) {
      if (packable(name, body)) {
        unowned.delete(body);
        refs.include(body, physicalOutputs?.[name] === body, name === seedFile(body));
      } else {
        // Packed members are authenticated by their retained source pack or by
        // the actual byte read below. Standalone resources have no such source.
        if (!(await available(name, body)))
          throw Object.assign(Error("Missing direct article payload: " + body), {
            code: "PAGE_PAYLOADS_UNAVAILABLE",
          });
        outputs[name] = body;
      }
    }
  if (unowned.size) throw Error("Unowned article payload reference");
  // The page search tree already owns coarse scan pages. Deliver their real
  // immutable addresses directly, without another global directory traversal.
  // Keep resource membership so the existing ownership diff retires removed
  // contribution seeds and preserves any shared native member.
  refs.directSeeds();
  if (seedRoot && refs.resource(seedRoot)) {
    // The search entry and physical directory bootstrap without consulting
    // the directory they introduce. Native content retains its shared packs.
    refs.direct(seedRoot);
    outputs[file(seedRoot)] = seedRoot;
    outputs[seedFile(seedRoot)] = seedRoot;
  }
  let retained = 0,
    sourceBytes = 0,
    produced = 0;
  let inheritedPacks = false,
    availablePack;
  if (inherited) {
    const affected = refs.affectedPacks(compactSmall ? 16 * 1024 : 0),
      put = refs.database.prepare(
        "CREATE TEMP TABLE pack_availability(hash TEXT PRIMARY KEY,available INTEGER NOT NULL) WITHOUT ROWID",
      );
    put.run();
    const record = refs.database.prepare("INSERT INTO pack_availability VALUES(?,?)"),
      known = refs.database.prepare("SELECT available FROM pack_availability WHERE hash=?"),
      batch = [];
    let complete = true;
    const verify = async () => {
      const present = await mapBoundedIO(
        batch,
        Math.min(8, store.writeConcurrency ?? 8),
        (pack) => store.has(pack.hash, 16 + 4 * Math.ceil(pack.rawBytes / 3)),
        { signal },
      );
      for (const [index, pack] of batch.entries()) {
        record.run(pack.hash, Number(present[index]));
        complete &&= present[index];
      }
      batch.length = 0;
    };
    for (const pack of previous.headers()) {
      batch.push(pack);
      if (batch.length === 8) await verify();
    }
    if (batch.length) await verify();
    availablePack = (pack) => Boolean(known.get(pack.hash).available);
    if (complete) {
      retained += refs.retainHealthy();
      for (const header of previous.headers()) {
        if (!affected(header.hash)) {
          outputs[file(header.hash)] = header.hash;
          continue;
        }
        const pack = previous.pack(header.hash);
        refs.release(pack.hash);
        const included = refs.source(pack);
        if (compactSmall && pack.rawBytes < 16 * 1024) continue;
        if (!included.live.length || included.bytes * 2 < pack.rawBytes) continue;
        const { live: _oldLive, ...raw } = pack;
        outputs[file(pack.hash)] = pack.hash;
        refs.place({
          ...raw,
          ...(included.live.length < pack.members.length ? { live: included.live } : {}),
        });
        retained += included.live.length;
      }
      inheritedPacks = true;
    } else refs.releaseAll();
  }
  if (previous && !inheritedPacks) {
    const batch = [],
      retain = async () => {
        const present = await mapBoundedIO(
          batch,
          Math.min(8, store.writeConcurrency ?? 8),
          (pack) =>
            availablePack ? availablePack(pack) : store.has(pack.hash, 16 + 4 * Math.ceil(pack.rawBytes / 3)),
          { signal },
        );
        for (const [index, pack] of batch.entries()) {
          signal?.throwIfAborted();
          const available = present[index],
            included = refs.source(pack, available);
          if (compactSmall && pack.rawBytes < 16 * 1024) continue;
          // A changed member invalidates placement, not the unchanged neighbours'
          // bytes. Keep their original source available even after loose CAS GC.
          // Reuse offsets while at least half the immutable container is current.
          // Below that occupancy, only its current members join the fresh frontier;
          // the ordinary target/max budgets compact them without moving healthy packs.
          if (!available || !included.live.length || included.bytes * 2 < pack.rawBytes) continue;
          const { live: _oldLive, ...raw } = pack;
          outputs[file(pack.hash)] = pack.hash;
          refs.place({
            ...raw,
            ...(included.live.length < pack.members.length ? { live: included.live } : {}),
          });
          retained += included.live.length;
        }
        batch.length = 0;
      };
    for (const pack of previous.packs()) {
      signal?.throwIfAborted();
      batch.push(pack);
      if (batch.length === 8) await retain();
    }
    if (batch.length) await retain();
  }
  const readPayload = async (hash) => {
    const payload = store.getAuthenticated ? await store.getAuthenticated(hash) : await store.get(hash);
    if (payload && digest(payload) === hash) return payload;
    return recoverCommitted(hash);
  };
  const loadPayload = async (hash, sources, restore = false) => {
    let payload = await readPayload(hash);
    if (payload) return payload;
    const { sourcePack, sourceOffset, sourceBytes } = refs.resource(hash) ?? {};
    if (sourcePack) {
      let source = sources.get(sourcePack);
      if (!source) {
        source = (async () => {
          const bytes = await readPayload(sourcePack);
          if (!bytes)
            throw Object.assign(Error("Missing article source pack"), { code: "PAGE_PAYLOADS_UNAVAILABLE" });
          return unwrapPayload(bytes);
        })();
        sources.set(sourcePack, source);
      }
      const raw = await source;
      payload = wrapPayload(raw.subarray(sourceOffset, sourceOffset + sourceBytes));
    }
    if (!payload || digest(payload) !== hash)
      throw Object.assign(Error("Missing article payload for packing: " + hash), {
        code: "PAGE_PAYLOADS_UNAVAILABLE",
      });
    if (restore && (await store.put(payload)) !== hash)
      throw Error("Recovered direct index resource changed: " + hash);
    return payload;
  };
  const directSources = new Map();
  for (const hash of refs.seedDirect()) {
    signal?.throwIfAborted();
    if (physicalOutputs?.[seedFile(hash)] !== hash || physicalOutputs?.[file(hash)] !== hash) {
      const payload = await loadPayload(hash, directSources, true);
      refs.directBytes(hash, unwrapPayload(payload).length);
    }
    outputs[seedFile(hash)] = hash;
    outputs[file(hash)] = hash;
    while (directSources.size > 8) directSources.delete(directSources.keys().next().value);
  }
  progress?.current(page, "定位独立资源和阅读组件");
  const directIndexes = await contentPayloadDirectIndexes({
    html,
    refs,
    outputs,
    previousRangeRoots: previous?.directRangeRoots,
    signal,
    read: async (hash) => {
      const payload = await loadPayload(hash, directSources, true);
      while (directSources.size > 8) directSources.delete(directSources.keys().next().value);
      return payload;
    },
  });
  directSources.clear();
  const stagedMounts = await stagePayloadMountGroups({
    store,
    reference: mountGroups,
    scopes: readingScopes,
    previous: previous?.mounts,
    refs,
    signal,
  });
  refs.preparePackingOrder();
  const publication = new ContentPublicationBuffer(store, {
    signal,
    onPublished(_entries, receipts) {
      for (const { hash, receipt } of receipts) refs.place({ hash, ...receipt });
    },
  });
  let buffers = [],
    members = [],
    size = 0;
  const flush = async () => {
    if (!members.length) return;
    signal?.throwIfAborted();
    const key = await publication.append(wrapPayload(Buffer.concat(buffers, size)), {
      rawBytes: size,
      members,
    });
    outputs[file(key)] = key;
    buffers = [];
    members = [];
    size = 0;
    produced++;
  };
  let after = 0;
  const placed = progress?.meter("placed", { unit: "资源位置" });
  progress?.current(page, "复用或装配页面资源包");
  for (;;) {
    const group = refs.page(after);
    if (!group.length) break;
    after = group.at(-1).ordinal;
    // This batch owns at most one read per old physical source. It is released
    // with the ordinary 16-record window instead of becoming another cache.
    const sources = new Map();
    const loaded = await settledResults(
      group.map(({ hash, pack }) => (pack ? null : loadPayload(hash, sources))),
    );
    for (const [index, { hash: key, pack }] of group.entries()) {
      signal?.throwIfAborted();
      // Unchanged physical containers are not a boundary for the changed
      // members' buffer; flushing here creates a new tiny pack at each edit.
      if (pack) continue;
      // Adjacent reading units share transport capacity. Their semantic mount
      // keys do not force tiny physical objects; explicit member addresses keep
      // each unit independently readable, and healthy old packs remain intact.
      const payload = loaded[index];
      sourceBytes += payload.length;
      const raw = unwrapPayload(payload),
        length = Math.ceil(raw.length / 3) * 3;
      refs.directBytes(key, raw.length);
      // Direct large or noncanonical legacy payloads keep their exact transport.
      if (!raw.length || !wrapPayload(raw).equals(payload) || length > PAYLOAD_PACK_MAX_RAW) {
        await flush();
        outputs[file(key)] = key;
        continue;
      }
      if (size + length > PAYLOAD_PACK_MAX_RAW) await flush();
      members.push({ digest: key, offset: size, bytes: raw.length });
      buffers.push(raw);
      if (length > raw.length) buffers.push(Buffer.alloc(length - raw.length));
      size += length;
      if (size >= PAYLOAD_PACK_TARGET_RAW) await flush();
    }
    placed?.add(group.length);
  }
  await flush();
  await publication.flush();
  // Every current coarse search page keeps its established direct name.
  // Older packed members remain readable through the compatible directory.
  for (const hash of refs.seedDirect()) outputs[seedFile(hash)] = hash;
  html = html.replace(markers, (tag, name, key) => {
    const location = refs.location(key);
    return location
      ? tag.replace(
          'data-shard-file="' + name + '"',
          'data-shard-file="' + payloadPackAddress(file(location.pack), location) + '"',
        )
      : tag;
  });
  // Keep the boot TOC's explicit physical address alongside its logical ID.
  html = html.replace(
    /<nav\b(?=[^>]*\bdata-toc-payload="1")[^>]*\bdata-shard-file="(content-shards\/([a-f0-9]{64})\.bin)"[^>]*>/gu,
    (tag, name, key) => {
      const location = refs.location(key),
        address = location ? payloadPackAddress(file(location.pack), location) : name;
      return (
        tag.replace(/\sdata-toc-resource="[^"]*"/u, "").slice(0, -1) + ` data-toc-resource="${address}">`
      );
    },
  );
  progress?.current(page, "写入页面资源目录");
  const directoryProduct = await prepareContentPayloadDirectory({
      store,
      database: refs.database,
      locations: refs.locations(),
      changes: refs.locationChanges(),
      previous: previous?.directory,
      physicalOutputs,
      signal,
    }),
    directory = directoryProduct.index;
  Object.assign(outputs, directoryProduct.outputs);
  progress?.current(page, "装配阅读组件与正文位置");
  const mounts = await preparePayloadMountGroups({
    store,
    staged: stagedMounts,
    previous: previous?.mounts,
    refs,
    physical: outputs,
    physicalOutputs,
    signal,
  });
  const mountRows =
    mounts &&
    (await preparePayloadMountRows({
      store,
      session,
      page,
      reading,
      previousSemantic,
      completedSemantic,
      database: refs.database,
      layout,
      refs,
      previous: previous?.mounts?.rows,
      previousReading: previous?.reading,
      directRangeRoots: directIndexes.rangeRoots,
      physicalOutputs,
      signal,
    }));
  if (mounts) {
    const placements = await preparePayloadMountPlacements({
      store,
      database: refs.database,
      previous: previous?.mounts?.placements,
      outputs: mounts.outputs,
      signal,
      localReading: [3, 4].includes(mountRows?.marker.reading),
    });
    if (placements) mounts.placements = mounts.receipt.placements = placements;
    mounts.receipt.outputs = await storeLogicalRangeEntries(store, Object.entries(mounts.outputs), signal);
  }
  if (mountRows) {
    Object.assign(mounts.outputs, mountRows.files);
    mounts.receipt.rows = mountRows.receipt;
  }
  if (mounts) Object.assign(outputs, mounts.outputs);
  if (directory || mounts || directIndexes.roots.length || directIndexes.rangeRoots.length) {
    const startup = await contentPayloadStartup(store, html, signal),
      direct = [],
      references = new Set([...startupReferences(html), ...startup.references]),
      mountDirect =
        mounts?.index && contentPayloadStartupMounts(refs.database, mounts.index, startup.ownerKeys, signal);
    for (const key of references) {
      if (!refs.resource(key)) continue;
      const location = refs.location(key);
      direct.push([
        key,
        key !== seedRoot && location ? payloadPackAddress(file(location.pack), location) : file(key),
      ]);
    }
    const marker =
      '<script type="application/json" id="airi-payload-directory" data-search-ignore>' +
      JSON.stringify({
        version: 1,
        ...(directory ? { index: directory } : {}),
        ...(mounts?.index ? { mounts: mounts.index } : {}),
        ...(mountRows ? { mountRows: mountRows.marker } : {}),
        ...(mounts?.placements ? { placements: mounts.placements } : {}),
        ...(mountDirect ? { mountDirect } : {}),
        ...(contentRoot ? { contentRoot } : {}),
        ...(flowRoot ? { flowRoot } : {}),
        ...(textLayoutRoot ? { textLayoutRoot } : {}),
        ...(direct.length ? { direct } : {}),
        ...(directIndexes.roots.length ? { directIndexRoots: directIndexes.roots } : {}),
        ...(directIndexes.rangeRoots.length ? { directRangeRoots: directIndexes.rangeRoots } : {}),
      }).replaceAll("<", "\\u003c") +
      "</script>";
    const at = html.indexOf("</head>");
    if (at < 0) throw Error("Article payload directory has no page head");
    html = html.slice(0, at) + marker + html.slice(at);
  }
  progress?.current(page, "保存页面交付记录");
  const state = await store.put(
    JSON.stringify({
      version: 2,
      format: PAYLOAD_PACK_FORMAT,
      packingPolicy,
      page,
      ...(directIndexes.rangeRoots.length ? { directRangeRoots: directIndexes.rangeRoots } : {}),
      packs: await refs.storePacks(store, previous),
      ...(ownership
        ? {
            ownership: {
              ...ownership.receipt,
              direct: await storeLogicalRangeEntries(store, refs.directOutputs(outputs), signal),
            },
          }
        : {}),
      ...(directoryProduct.receipt ? { directory: directoryProduct.receipt } : {}),
      ...(mounts && (mounts.index || mountRows) ? { mounts: mounts.receipt } : {}),
      ...(readingImplementation ? { readingImplementation } : {}),
      ...(reading ? { reading } : {}),
    }),
  );
  return {
    html,
    outputs,
    state,
    work: {
      pageContentPackRecords: refs.size,
      pageContentPackedRecords: refs.packedRecords,
      pageContentPackRetainedRecords: retained,
      pageContentPacksProduced: produced,
      pageContentPacksRetained: refs.packCount - produced,
      pageContentPackSourceBytes: sourceBytes,
      pageContentDirectIndexResources: directIndexes.resources,
      pageContentDirectIndexBytes: directIndexes.bytes,
      pageContentCommittedRecovered: committedRecovered,
      ...directoryProduct.work,
      ...mounts?.work,
    },
  };
}
