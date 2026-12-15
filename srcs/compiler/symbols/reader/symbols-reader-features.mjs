/** Language-neutral, opt-in reader feature sidecar. Uses the existing typed
 * immutable table DAG, so offline/resource closure validation is unchanged.
 * This does not advertise capabilities or bypass the base index compiler gate. */
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { validateRef, NAV_FEATURE_ABI, readerAttachmentRefs } from "../../navigation/navigation-protocol.mjs";
import { packReaderNameIndex } from "./symbols-reader-name-index.mjs";
import { packReaderInlayRange } from "./symbols-reader-inlay-range.mjs";
import { hash, relativePath } from "../symbols-contract.mjs";
import { packReaderAudit } from "./symbols-reader-audit.mjs";
import { materializeReaderRaw, isDeferredRaw } from "../../reader/proofs/reader-raw-pages.mjs";
import { splitReaderTelemetry } from "../../reader/reader-telemetry.mjs";
import { readerHierarchyRangePolicy } from "./symbols-reader-range-policy.mjs";
import { documentHighlightPositions } from "./symbols-reader-highlight-positions.mjs";
import { hierarchyPreparePositions } from "./symbols-reader-hierarchy-positions.mjs";
import { withNavigationPartitions } from "../../navigation/navigation-partition-memo.mjs";
import { withSourceReaderInput } from "../../source/inputs/source-reader-input.mjs";
import { verifyOwnedReaderAudit } from "../../reader/proofs/reader-audit-proof.mjs";
import { ReaderFeatureReader } from "../../../src/shared/reader/reader-features.mjs";
import { retainedReaderAssemblyInput } from "../../article/reader-assembly-input.mjs";
import { lazyReaderCaptureInput } from "./symbols-reader-capture.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { cpuWorkers, ioConcurrency } from "../../execution/execution-access.mjs";

export const READER_FEATURE_ABI = "airi-reader-features/1";
const statuses = new Set(["result", "queried-empty", "not-covered", "failed", "unsupported"]);
const JSON_LIMIT = 8 * 1024 * 1024;

function captureAssemblyInput(value) {
  const snapshot = structuredClone(value),
    special = [];
  // JSON object order is deliberately retained. A side list distinguishes
  // undefined/holes/non-finite numbers from omitted fields and real nulls.
  // V8 serialization is not a stable cross-process identity for equal objects.
  const text = JSON.stringify(snapshot);
  const visit = (item, parts) => {
    if (item === undefined) special.push([parts, "undefined"]);
    else if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)))
      special.push([parts, String(item), Object.is(item, -0)]);
    else if (item && typeof item === "object") {
      if (Array.isArray(item))
        for (let i = 0; i < item.length; i++) {
          const next = [...parts, i];
          if (Object.hasOwn(item, i)) visit(item[i], next);
          else special.push([next, "hole"]);
        }
      else {
        if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
          throw Error("reader assembly inputs must be plain data");
        for (const [name, child] of Object.entries(item)) visit(child, [...parts, name]);
      }
    }
  };
  visit(snapshot, []);
  return { snapshot, identity: keyOf("ReaderAssemblyInput/1", digest(text), special) };
}

export async function packReaderJsonResource(graph, value) {
  const text = canonical(value),
    bytes = Buffer.byteLength(text);
  if (bytes > JSON_LIMIT) throw Error("reader record requires finer semantic pagination");
  // Most semantic records fit in one bounded object. Keep legacy chunked JSON
  // for large records; do not create three resource tables for every tiny item.
  if (text.length <= 4096)
    return graph.table([["value", { abi: "reader-json-inline/1", digest: digest(text), bytes, text }]]);
  const parts = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + 4096, text.length);
    if (end < text.length && /[\ud800-\udbff]/u.test(text[end - 1])) end--;
    parts.push([String(parts.length), text.slice(at, end)]);
    at = end;
  }
  const meta = await graph.table([
    [
      "value",
      {
        abi: "reader-json/1",
        digest: digest(text),
        bytes,
        parts: parts.length,
      },
    ],
  ]);
  const chunks = await graph.table(parts);
  return graph.table(
    [
      ["meta", meta],
      ["chunks", chunks],
    ],
    { resources: true },
  );
}

async function featureResource(graph, feature, onItem, positionFile, inlayBytes, hierarchyContext) {
  if (
    !feature ||
    !statuses.has(feature.status) ||
    (feature.items !== undefined && !Array.isArray(feature.items))
  )
    throw Error("invalid reader feature state");
  const { items = [], ...attributes } = feature;
  // Query catalogs retain empty rows as coverage evidence, not hierarchy answers.
  const emptyQueryCatalog =
    feature.coverage === "outline-selections-and-file-entry" &&
    items.every(
      (item) =>
        Number.isSafeInteger(item.offset) &&
        item.offset >= 0 &&
        item.status === "queried-empty" &&
        Array.isArray(item.items) &&
        !item.items.length,
    );
  if (feature.status === "queried-empty" && items.length && !emptyQueryCatalog)
    throw Error("reader empty state contains answers");
  if (["not-covered", "failed", "unsupported"].includes(feature.status) && items.length)
    throw Error("reader unavailable state contains answers");
  const meta = await packReaderJsonResource(graph, {
    ...attributes,
    count: items.length,
    itemsEncoding: "record-batches/1",
  });
  const entries = [];
  let page = [],
    pageBytes = 2;
  const flush = async () => {
    if (!page.length) return;
    const ref = await graph.table(page.map((row, slot) => [String(slot), row.text]));
    for (let slot = 0; slot < page.length; slot++) {
      const row = page[slot],
        locator = { abi: "reader-record-ref/1", page: ref, key: String(slot) };
      entries.push([String(row.at), locator]);
      onItem?.(row.at, locator);
    }
    page = [];
    pageBytes = 2;
  };
  for (let at = 0; at < items.length; at++) {
    const text = canonical(items[at]);
    // The table stores JSON text as a string, so count its escaped entry plus
    // the enclosing array and commas exactly as NavigationCodecGraph does.
    let bytes = Buffer.byteLength(canonical([String(page.length), text]));
    if (page.length && (pageBytes + bytes + 1 > 32768 || page.length >= 64)) {
      await flush();
      bytes = Buffer.byteLength(canonical(["0", text]));
    }
    if (bytes + 2 > 32768) {
      await flush();
      const ref = await packReaderJsonResource(graph, items[at]);
      entries.push([String(at), ref]);
      onItem?.(at, ref);
    } else {
      pageBytes += bytes + (page.length ? 1 : 0);
      page.push({ at, text });
    }
  }
  await flush();
  const batches = [];
  for (let start = 0; start < entries.length; start += 64) {
    const batch = entries.slice(start, start + 64).map(([, ref], slot) => [String(slot), ref]);
    batches.push([String(start / 64), await graph.table(batch, { resources: "reader-records/1" })]);
  }
  const table = await graph.table(batches, { resources: true });
  const children = [
    ["meta", meta],
    ["items", table],
  ];
  if (inlayBytes !== undefined) {
    if (
      items.some((item) => !Number.isSafeInteger(item.offset) || item.offset < 0 || item.offset > inlayBytes)
    )
      throw Error("Inlay hint outside frozen source");
    children.push([
      "byteRanges",
      await packReaderInlayRange(
        graph,
        items,
        entries.map(([, ref]) => ref),
      ),
    ]);
  }
  if (hierarchyContext !== undefined) {
    const positions = hierarchyPreparePositions(items, hierarchyContext);
    const entries = [];
    for (const [offset, { answer }] of positions)
      entries.push([String(offset), await packReaderJsonResource(graph, answer)]);
    children.push(["positions", await graph.table(entries, { resources: true })]);
  }
  if (positionFile) {
    const { positions } = documentHighlightPositions(items, positionFile, feature.context);
    const resources = new Map();
    const entries = [];
    for (const [offset, record] of positions) {
      if (!resources.has(record)) resources.set(record, await packReaderJsonResource(graph, record.answer));
      entries.push([String(offset), resources.get(record)]);
    }
    children.push(["positions", await graph.table(entries, { resources: true })]);
  }
  return graph.table(children, { resources: true });
}

export async function packReaderFeatures(graph, options) {
  const retained = retainedReaderAssemblyInput(options.features);
  options = { ...options, features: splitReaderTelemetry(options.features).semantic };
  if (options.partitionCache === false) {
    if (!options.onAudit && isDeferredRaw(options.features.raw))
      options = {
        ...options,
        features: { ...options.features, raw: await materializeReaderRaw(options.features.raw) },
      };
    return packReaderFeaturePartitions(graph, options);
  }
  if (options.onAudit !== undefined && typeof options.onAudit !== "function")
    throw Error("invalid reader audit retention hook");
  // The completed assembly is also a node. Otherwise a hot invocation still
  // repeats every file/edge validation and opens thousands of partition proofs.
  // Exact normalized inputs + exact base root justify this fast path; a changed
  // scope misses only this node and falls through to the smaller partitions.
  // Preserve traversal order too: derived symbol catalogs retain the ordered
  // native/workspace answers and collected file order. Do not silently sort
  // the compute snapshot while keeping an order-insensitive proof identity.
  // Lossless snapshot: JSON would erase an explicitly invalid `undefined`
  // policy and turn it into an absent legacy field before validation.
  const { raw, ...semantic } = options.features,
    { snapshot: captured, identity } = retained ?? captureAssemblyInput(semantic);
  const inputCounter = retained ? "readerAssemblyInputReuses" : "readerAssemblyInputSnapshots";
  graph.counters[inputCounter] = (graph.counters[inputCounter] ?? 0) + 1;
  const index = { ...validateRef(options.index) },
    detached = Boolean(options.onAudit);
  const rawText = detached ? null : canonical(await materializeReaderRaw(raw));
  const features = { ...captured, raw: detached ? [] : JSON.parse(rawText) };
  const delivery = await packReaderAssembly(graph, {
    index,
    identity,
    detached,
    rawIdentity: detached ? "detached-audit" : digest(rawText),
    load: async () => features,
  });
  // Raw audit pages remain independent evidence. Changing a raw response must
  // not silently retain its old descriptor even when normalized answers match.
  if (detached)
    await options.onAudit(
      await packReaderAudit(graph.store, { index, delivery, features: { ...captured, raw } }),
    );
  return delivery;
}

/** The opaque input comes from an authenticated capture inventory, never a
 * caller-supplied semantic digest. Body misses still perform full validation. */
export async function packLazyReaderFeatures(graph, { index, input: handle, onAudit }) {
  if (typeof onAudit !== "function") throw Error("lazy reader requires retained audit hook");
  const input = lazyReaderCaptureInput(handle);
  index = { ...validateRef(index) };
  const delivery = await packReaderAssembly(graph, {
    index,
    identity: input.identity,
    detached: true,
    rawIdentity: "detached-audit",
    load: async () => ({ ...splitReaderTelemetry(await input.load()).semantic, raw: [] }),
  });
  await onAudit(await packReaderAudit(graph.store, { index, delivery, features: input }));
  graph.counters.readerLazyAssemblies = (graph.counters.readerLazyAssemblies ?? 0) + 1;
  return delivery;
}

async function packReaderAssembly(graph, { index, identity, detached, rawIdentity, load }) {
  return withNavigationPartitions(graph, (partitionMemo) =>
    partitionMemo.partition("complete-reader", { index, semantic: identity, raw: rawIdentity }, async () => {
      // The semantic body records every source lookup made by its validator.
      // A different delivery inventory reattaches that exact dependency set;
      // it does not require rereading all native hierarchy/outline answers.
      const base = await graph.read(index);
      if (base.kind !== "index" || base.abi === "airi-navigation/5")
        throw Error("reader sidecar must bind a single actual navigation variant");
      validateRef(base.files);
      let validatedHere = false;
      const core = await partitionMemo.partition(
        "reader-body-core",
        { semantic: identity, raw: rawIdentity },
        async () => {
          const body = await packReaderFeaturePartitions(graph, {
            index,
            features: await load(),
            partitionMemo,
            onAudit: detached ? () => {} : undefined,
            deferAudit: detached,
            bodyOnly: true,
          });
          validatedHere = true;
          return body;
        },
      );
      const body = await partitionMemo.partition(
        "reader-body",
        { files: base.files, semantic: identity, raw: rawIdentity },
        async () => {
          if (!validatedHere) await verifyReaderSourceAttachment(graph, base.files, core);
          return core;
        },
      );
      const template = await new ReaderFeatureReader(graph).json(await graph.lookup(body, "meta"));
      if (Object.hasOwn(template, "index")) throw Error("reader body contains a stale index attachment");
      const metadata = { ...template, index };
      const entries = [
        [
          "meta",
          await partitionMemo.partition("metadata", metadata, () => packReaderJsonResource(graph, metadata)),
        ],
        ["index", index],
      ];
      for (const name of [
        "sources",
        "files",
        "hierarchy",
        "hierarchySelections",
        "workspaceSymbols",
        "symbolCatalog",
        "symbolSearch",
        "boundaries",
        ...(!detached ? ["raw"] : []),
      ])
        entries.push([name, validateRef(await graph.lookup(body, name))]);
      return partitionMemo.partition("delivery", entries, () => graph.table(entries, { resources: true }));
    }),
  );
}

async function verifyReaderSourceAttachment(graph, files, body) {
  const pending = [validateRef(await graph.lookup(body, "sources"))];
  while (pending.length) {
    const table = await graph.read(pending.pop());
    if (table.kind !== "table") throw Error("invalid reader source witness");
    if (!table.entries) {
      pending.push(...Object.values(table.children));
      continue;
    }
    for (const [name, expected] of table.entries) {
      relativePath(name, "reader source");
      hash(expected.hash);
      const ref = await graph.lookup(files, name);
      if (!ref) throw Error(`reader source is outside static delivery: ${name}`);
      const actual = await graph.read(ref);
      if (actual.kind !== "file" || actual.hash !== expected.hash || actual.bytes !== expected.bytes)
        throw Error(`reader source and base navigation disagree: ${name}`);
      graph.counters.readerSourceAttachments = (graph.counters.readerSourceAttachments ?? 0) + 1;
    }
  }
}
async function packReaderFeaturePartitions(
  graph,
  { index, features, onAudit, partitionMemo, deferAudit = false, bodyOnly = false },
) {
  const partition = (kind, inputs, compute) =>
    partitionMemo ? partitionMemo.partition(kind, inputs, compute) : compute();
  if (onAudit !== undefined && typeof onAudit !== "function")
    throw Error("invalid reader audit retention hook");
  validateRef(index);
  const root = await graph.read(index);
  if (root.kind !== "index" || root.abi === "airi-navigation/5")
    throw Error("reader sidecar must bind a single actual navigation variant");
  hash(features.context);
  hash(features.toolDigest);
  if (!features.abi || !features.sourceIdentities || !features.files || !features.hierarchy)
    throw Error("incomplete sealed reader answers");
  const verified = new Map();
  const source = async (name) => {
    relativePath(name, "reader source");
    if (!verified.has(name))
      verified.set(
        name,
        (async () => {
          const expected = features.sourceIdentities[name];
          if (!expected) throw Error(`reader source identity is missing: ${name}`);
          hash(expected.hash);
          const ref = await graph.lookup(root.files, name);
          if (!ref) throw Error(`reader source is outside static delivery: ${name}`);
          const actual = await graph.read(ref);
          if (actual.kind !== "file" || actual.hash !== expected.hash || actual.bytes !== expected.bytes)
            throw Error(`reader source and base navigation disagree: ${name}`);
          return expected;
        })(),
      );
    return verified.get(name);
  };
  const location = async (value) => {
    if (Array.isArray(value)) {
      for (const item of value) await location(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Object.hasOwn(value, "file")) {
      const identity = await source(value.file);
      const ranges = [value, value.range, value.selection].filter((item) => item && item.start !== undefined);
      for (const range of ranges)
        if (
          !Number.isSafeInteger(range.start) ||
          !Number.isSafeInteger(range.end) ||
          range.start < 0 ||
          range.end < range.start ||
          range.end > identity.bytes
        )
          throw Error("reader byte range is outside delivered source");
      if (
        value.offset !== undefined &&
        (!Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset > identity.bytes)
      )
        throw Error("invalid delivered reader offset");
    }
    for (const [name, item] of Object.entries(value)) if (name !== "file") await location(item);
  };
  // Raw protocol responses intentionally retain absolute paths and are audit
  // evidence, not navigable frontend answers. Only converted answers pass here.
  for (const [name, feature] of Object.entries(features.files)) {
    const identity = await source(name);
    if (identity.hash !== feature.sourceHash || feature.context !== features.context)
      throw Error("reader file feature context mismatch");
    for (const row of feature.documentHighlights?.items ?? [])
      if (!Number.isSafeInteger(row.offset) || row.offset < 0 || row.offset > identity.bytes)
        throw Error("document highlight query offset is outside delivered source");
    await location(feature);
  }
  await location(features.workspaceSymbols);
  await location(features.hierarchy);
  const familyOf = (node) => node.family ?? "callHierarchy";
  for (const [id, node] of Object.entries(features.hierarchy)) {
    hash(id);
    if (node.id !== id || !["callHierarchy", "typeHierarchy"].includes(familyOf(node)))
      throw Error("invalid reader hierarchy identity or family");
    if (node.continuation) {
      const target = features.hierarchy[node.continuation.id];
      if (
        node.continuation.policy !== "own-file-native-witness/1" ||
        !target ||
        target.continuation ||
        node.file === node.queryOrigin ||
        target.queryOrigin !== target.file ||
        node.continuation.queryOrigin !== target.queryOrigin ||
        node.file !== target.file ||
        node.family !== target.family ||
        node.kind !== target.kind ||
        node.selection.start !== target.selection.start ||
        node.selection.end !== target.selection.end ||
        node.semanticWitness?.kind !== "clangd17-issued-origin-data/1" ||
        target.semanticWitness?.kind !== node.semanticWitness.kind ||
        !/^[A-F0-9]{16}$/u.test(node.semanticWitness.symbolID) ||
        target.semanticWitness.symbolID !== node.semanticWitness.symbolID
      )
        throw Error("unproven reader hierarchy continuation");
    }
    for (const direction of ["incoming", "outgoing"])
      for (const edge of node[direction]?.items ?? []) {
        if (!Object.hasOwn(features.hierarchy, edge.item)) throw Error("reader hierarchy target is missing");
        if (familyOf(features.hierarchy[edge.item]) !== familyOf(node))
          throw Error("reader hierarchy edge crosses families");
        if (familyOf(node) === "typeHierarchy" && edge.from?.length)
          throw Error("reader type hierarchy contains call sites");
      }
  }
  for (const file of Object.values(features.files))
    for (const family of ["callHierarchy", "typeHierarchy"])
      for (const prepared of file[family]?.items ?? []) {
        if (!Array.isArray(prepared.items)) throw Error("invalid reader hierarchy preparation");
        for (const id of prepared.items) {
          if (!Object.hasOwn(features.hierarchy, id))
            throw Error("reader hierarchy preparation target is missing");
          if (familyOf(features.hierarchy[id]) !== family)
            throw Error("reader hierarchy preparation family mismatch");
        }
      }
  const assembleFile = async ([name, feature]) => {
    const assemble = async () => {
      const entries = [
        [
          "identity",
          await packReaderJsonResource(graph, {
            sourceHash: feature.sourceHash,
            context: feature.context,
          }),
        ],
      ];
      for (const [action, value] of Object.entries(feature))
        if (!["sourceHash", "context"].includes(action))
          entries.push([
            action,
            await featureResource(
              graph,
              value,
              undefined,
              action === "documentHighlights" ? name : undefined,
              action === "inlayHints" ? features.sourceIdentities[name].bytes : undefined,
              ["callHierarchy", "typeHierarchy"].includes(action) ? features.context : undefined,
            ),
          ]);
      return graph.table(entries, { resources: true });
    };
    const ref = partitionMemo
      ? await partitionMemo.partition(
          "file",
          { name, feature, source: features.sourceIdentities[name] },
          assemble,
        )
      : await assemble();
    return [name, ref];
  };
  const assembleHierarchy = async ([id, node]) => {
    hash(id);
    const { incoming, outgoing, ...identity } = node;
    const assemble = async () =>
      graph.table(
        [
          ["identity", await packReaderJsonResource(graph, identity)],
          ["incoming", await featureResource(graph, incoming)],
          ["outgoing", await featureResource(graph, outgoing)],
        ],
        { resources: true },
      );
    return [
      id,
      partitionMemo ? await partitionMemo.partition("hierarchy", { id, node }, assemble) : await assemble(),
    ];
  };
  // Independent file and hierarchy leaves share one bounded frontier. Their
  // durable proof publications can batch together while other leaves encode
  // and compress; every parent still waits for its completed child closures.
  const fileInputs = Object.entries(features.files).sort(([a], [b]) => a.localeCompare(b));
  const hierarchyInputs = Object.entries(features.hierarchy).sort(([a], [b]) => a.localeCompare(b));
  const jobs = [];
  for (let at = 0; at < Math.max(fileInputs.length, hierarchyInputs.length); at++) {
    if (at < fileInputs.length) jobs.push({ kind: "file", input: fileInputs[at] });
    if (at < hierarchyInputs.length) jobs.push({ kind: "hierarchy", input: hierarchyInputs[at] });
  }
  const completed = await mapBoundedIO(jobs, ioConcurrency(jobs.length), async (job) => ({
    kind: job.kind,
    row: await (job.kind === "file" ? assembleFile(job.input) : assembleHierarchy(job.input)),
  }));
  const files = completed.filter((job) => job.kind === "file").map((job) => job.row);
  const hierarchy = completed.filter((job) => job.kind === "hierarchy").map((job) => job.row);
  // Declaration projections are already authenticated native hierarchy items.
  // Keep every distinct compiler node at an identical macro projection; the
  // runtime additionally checks queryOrigin before reusing one for a caller.
  const selectionGroups = new Map();
  for (const [id, node] of Object.entries(features.hierarchy)) {
    const key = canonical([familyOf(node), node.file, node.selection.start]);
    const group = selectionGroups.get(key) ?? [];
    group.push(id);
    selectionGroups.set(key, group);
  }
  const selectionInputs = [...selectionGroups].sort(([a], [b]) => a.localeCompare(b));
  const selectionEntries = await mapBoundedIO(
    selectionInputs,
    ioConcurrency(selectionInputs.length),
    async ([key, ids]) => [key, await packReaderJsonResource(graph, ids.sort())],
  );
  const hierarchySelections = await partition("hierarchy-selections", selectionEntries, () =>
    graph.table(selectionEntries, { resources: true }),
  );
  const metadata = {
    abi: READER_FEATURE_ABI,
    adapter: features.abi,
    context: features.context,
    toolDigest: features.toolDigest,
    upstream: features.upstream ?? null,
    // Keep the version-bound native witness available to offline audits. A
    // policy string alone must not stand in for its service/coverage contract.
    ...(features.isolatedNativeContract ? { isolatedNativeContract: features.isolatedNativeContract } : {}),
    ...(Object.hasOwn(features, "hierarchyRangePolicy")
      ? { hierarchyRangePolicy: readerHierarchyRangePolicy(features) }
      : {}),
    ...(features.protocolSources
      ? {
          protocolSources: {
            ...features.protocolSources,
            bindings: features.protocolSources.bindings.filter((binding) => verified.has(binding.file)),
            primary: Object.fromEntries(
              Object.entries(features.protocolSources.primary).filter(([name]) => verified.has(name)),
            ),
            preferred: Object.fromEntries(
              Object.entries(features.protocolSources.preferred).filter(([name]) => verified.has(name)),
            ),
          },
        }
      : {}),
    ...(!bodyOnly ? { index } : {}),
    counters: features.counters,
    boundary: "Static sidecar only; frontend feature wiring and PRE acceptance remain required",
  };
  const meta = await partition("metadata", metadata, () => packReaderJsonResource(graph, metadata));
  const sourceEntries = await Promise.all(
    [...verified].map(async ([name, promise]) => [name, await promise]),
  );
  const sources = await partition("source-table", sourceEntries, () => graph.table(sourceEntries));
  const raw = [];
  if (!onAudit)
    for (let at = 0; at < features.raw.length; at++)
      raw.push([
        String(at),
        await partition("raw-record", features.raw[at], () =>
          packReaderJsonResource(graph, features.raw[at]),
        ),
      ]);
  // A partial workspace result cannot replace collected authored symbols.
  // Retain the original workspace answer; derive search from both real LSP
  // products, never from textual guesses or presumed compiler-name identity.
  let searchCatalog = features.workspaceSymbols;
  if (
    (searchCatalog.status === "queried-empty" ||
      (searchCatalog.status === "result" && searchCatalog.items.length > 0)) &&
    searchCatalog.complete !== true
  ) {
    const items = [],
      seen = new Set();
    const flatten = (values, file, container = "") => {
      for (const item of values) {
        const name = item.file ?? file,
          range = item.selection ?? item.range ?? item;
        if (
          typeof item.name === "string" &&
          item.name &&
          Number.isSafeInteger(range.start) &&
          Number.isSafeInteger(range.end)
        ) {
          const key = canonical([name, range.start, range.end, item.name, item.kind]);
          if (!seen.has(key)) {
            seen.add(key);
            items.push({
              file: name,
              name: item.name,
              kind: item.kind,
              start: range.start,
              end: range.end,
              ...(container ? { containerName: container } : {}),
            });
          }
        }
        flatten(item.children ?? [], name, container ? `${container}.${item.name}` : item.name);
      }
    };
    for (const [name, file] of Object.entries(features.files))
      if (file.outline?.status === "result") flatten(file.outline.items, name);
    if (items.length && searchCatalog.status === "queried-empty")
      searchCatalog = {
        status: "result",
        items,
        complete: false,
        coverage: "collected-document-symbols",
        source: "textDocument/documentSymbol",
        reason: "Search covers collected document symbols, not an exhaustive workspace/symbol response",
      };
    else if (items.length && searchCatalog.status === "result") {
      const key = (item) => canonical([item.file, item.start, item.end, item.name, item.kind]),
        native = new Set(searchCatalog.items.map(key)),
        additions = items.filter((item) => !native.has(key(item)));
      // Only exactly equal named source projections deduplicate. Different
      // native names/kinds sharing a macro range remain distinct real answers.
      if (additions.length) {
        const { items: workspaceItems, ...workspaceCoverage } = searchCatalog;
        searchCatalog = {
          status: "result",
          items: [...workspaceItems, ...additions],
          complete: false,
          coverage: "workspace-and-collected-document-symbols/1",
          source: "workspace/symbol + textDocument/documentSymbol",
          workspaceCoverage,
          workspaceItemCount: workspaceItems.length,
          outlineAdditions: additions.length,
          reason:
            "Search retains partial native workspace results and every collected document symbol; it is not an exhaustive workspace or SDK catalogue",
        };
      }
    }
    await location(searchCatalog);
  }
  const nativeCatalog = await partition("workspace-catalog", features.workspaceSymbols, () =>
    featureResource(graph, features.workspaceSymbols),
  );
  // Search and its item references form one deterministic derived product.
  // The private pair table is not added to the public protocol; retrieving its
  // two roots avoids encoding the unchanged catalog and name index again.
  let symbolCatalog, symbolSearch;
  const assembleSearch = async () => {
    const refs = [];
    symbolCatalog = await featureResource(graph, searchCatalog, (at, ref) => {
      refs[at] = ref;
    });
    symbolSearch = await packReaderNameIndex(
      graph,
      searchCatalog.items,
      refs,
      searchCatalog.complete === true,
    );
    return graph.table(
      [
        ["catalog", symbolCatalog],
        ["search", symbolSearch],
      ],
      { resources: true },
    );
  };
  if (partitionMemo) {
    const pair = await partition("symbol-search", searchCatalog, assembleSearch);
    symbolCatalog = await graph.lookup(pair, "catalog");
    symbolSearch = await graph.lookup(pair, "search");
    validateRef(symbolCatalog);
    validateRef(symbolSearch);
  } else {
    const refs = [];
    symbolCatalog = await featureResource(graph, searchCatalog, (at, ref) => {
      refs[at] = ref;
    });
    symbolSearch = await packReaderNameIndex(
      graph,
      searchCatalog.items,
      refs,
      searchCatalog.complete === true,
    );
  }
  const deliveryEntries = [
    ["meta", meta],
    ...(!bodyOnly ? [["index", index]] : []),
    ["sources", sources],
    ["files", await partition("file-table", files, () => graph.table(files, { resources: true }))],
    [
      "hierarchy",
      await partition("hierarchy-table", hierarchy, () => graph.table(hierarchy, { resources: true })),
    ],
    ["hierarchySelections", hierarchySelections],
    ["workspaceSymbols", nativeCatalog],
    ["symbolCatalog", symbolCatalog],
    ["symbolSearch", symbolSearch],
    [
      "boundaries",
      await partition("boundaries", features.boundaries, () =>
        packReaderJsonResource(graph, features.boundaries),
      ),
    ],
    ...(!onAudit
      ? [["raw", await partition("raw-table", raw, () => graph.table(raw, { resources: true }))]]
      : []),
  ];
  const delivery = await partition("delivery", deliveryEntries, () =>
    graph.table(deliveryEntries, { resources: true }),
  );
  if (onAudit && !deferAudit)
    await onAudit(await packReaderAudit(graph.store, { index, delivery, features }));
  return delivery;
}

/** Registry keeps language/build contexts distinct; a window model is not a
 * file identity. Each sidecar binds the immutable base index, not this wrapper. */
export async function attachCapturedReaderFeatures(graph, index, capture, { onAudit } = {}) {
  index = { ...validateRef(index) };
  if (typeof onAudit !== "function") throw Error("captured reader requires retained audit hook");
  return withSourceReaderInput(graph.store.root, capture, async (input) => {
    const bundle = await withNavigationPartitions(graph, (memo) =>
      memo.partition("captured-attachment", { index, input: input.identity }, async () => {
        const audits = [];
        const handles = await input.open(),
          onAudit = (audit) => audits.push(audit);
        const attached = handles
          ? await attachLazyReaderFeatures(graph, index, handles, { onAudit })
          : await attachReaderFeatures(graph, index, await input.load(), { onAudit });
        for (const audit of audits)
          await verifyOwnedReaderAudit(graph.store, audit, {
            index,
            delivery: audit.delivery,
            context: audit.context,
          });
        // Private memo bundle, not reachable from the delivered index. Public
        // resource traversal cannot accidentally publish raw audit responses.
        const evidence = await graph.table([["value", { abi: "retained-reader-attachment/1", audits }]]);
        return graph.table(
          [
            ["index", attached],
            ["evidence", evidence],
          ],
          { resources: true },
        );
      }),
    );
    const attached = await graph.lookup(bundle, "index"),
      evidence = await graph.lookup(bundle, "evidence");
    const value = await graph.lookup(evidence, "value");
    validateRef(attached);
    if (value?.abi !== "retained-reader-attachment/1" || !Array.isArray(value.audits))
      throw Error("incomplete retained reader attachment");
    // The bundle is only an attachment certificate. Audit ownership remains
    // independently checked, and its strict reader can recover evicted pages.
    for (const audit of value.audits) {
      await verifyOwnedReaderAudit(graph.store, audit, {
        index,
        delivery: audit.delivery,
        context: audit.context,
      });
      await onAudit(audit);
    }
    graph.counters.readerCaptureLoads =
      (graph.counters.readerCaptureLoads ?? 0) + input.work.readerCaptureLoads;
    graph.counters.readerCaptureManifests =
      (graph.counters.readerCaptureManifests ?? 0) + input.work.readerCaptureManifests;
    graph.counters.readerRawRecords = (graph.counters.readerRawRecords ?? 0) + input.work.readerRawRecords;
    graph.counters.readerRawDeferredRecords =
      (graph.counters.readerRawDeferredRecords ?? 0) + input.work.readerRawDeferredRecords;
    return attached;
  });
}

export async function attachReaderFeatures(graph, index, collections, { onAudit } = {}) {
  if (!collections.length) return index;
  if (collections.length > 64) throw Error("Reader language context registry exceeds its budget");
  return attachReaderScopes(
    graph,
    index,
    collections.map((features) => ({
      context: features.context,
      load: async (onAudit) => ({
        root: await packReaderFeatures(graph, { index, features, onAudit }),
        files: Object.keys(features.files),
      }),
    })),
    onAudit,
  );
}

async function readerFileNames(graph, ref, depth = 0) {
  if (depth > 64) throw Error("invalid reader file table depth");
  const node = await graph.read(ref);
  if (node.kind !== "table") throw Error("invalid reader file table");
  if (node.entries) {
    if (node.resources !== true) throw Error("invalid reader file table references");
    return node.entries.map(([name, child]) => {
      relativePath(name, "reader file");
      validateRef(child);
      return name;
    });
  }
  const names = [];
  for (const child of Object.values(node.children ?? {}))
    names.push(...(await readerFileNames(graph, child, depth + 1)));
  return names;
}
async function attachLazyReaderFeatures(graph, index, handles, { onAudit }) {
  if (!handles.length) return index;
  if (handles.length > 64) throw Error("Reader language context registry exceeds its budget");
  return attachReaderScopes(
    graph,
    index,
    handles.map((handle) => ({
      context: lazyReaderCaptureInput(handle).context,
      load: async (onAudit) => {
        const root = await packLazyReaderFeatures(graph, { index, input: handle, onAudit });
        const files = await readerFileNames(graph, await graph.lookup(root, "files"));
        graph.counters.readerRegistryFileRows = (graph.counters.readerRegistryFileRows ?? 0) + files.length;
        return { root, files };
      },
    })),
    onAudit,
  );
}
async function attachReaderScopes(graph, index, collections, onAudit) {
  const value = await graph.read(index);
  if (value.kind !== "index" || value.abi === "airi-navigation/5" || value.readerFeatures)
    throw Error("Reader attachment requires an unwrapped single navigation context");
  if (onAudit !== undefined && typeof onAudit !== "function")
    throw Error("invalid reader audit retention hook");
  if (new Set(collections.map(({ context }) => context)).size !== collections.length)
    throw Error("Duplicate reader collection context");

  // Each scope owns its file and hierarchy inputs. Bound simultaneous loads
  // by the active memory grant and keep audit callbacks in source order.
  const completed = await mapBoundedIO(
    collections,
    cpuWorkers({ perWorkerBytes: 4 * 2 ** 30, items: collections.length }),
    async ({ context, load }) => {
      const audits = [];
      const result = await load(onAudit && ((audit) => audits.push(audit)));
      return { context, ...result, audits };
    },
  );
  const files = new Map(),
    scopes = new Map();
  for (const { context, root, files: scopeFiles } of completed) {
    scopes.set(context, root);
    for (const file of scopeFiles) {
      if (files.has(file)) throw Error(`Ambiguous reader context for frozen file: ${file}`);
      files.set(file, root);
    }
  }
  if (onAudit) for (const { audits } of completed) for (const audit of audits) await onAudit(audit);
  const meta = await graph.table([
    ["value", { abi: "airi-reader-registry/1", contexts: [...scopes.keys()].sort() }],
  ]);
  const registry = await graph.table(
    [
      ["meta", meta],
      ["files", await graph.table([...files], { resources: true })],
      ["scopes", await graph.table([...scopes], { resources: true })],
    ],
    { resources: true },
  );
  const wrapped = { ...value, abi: NAV_FEATURE_ABI, readerFeatures: { root: registry, index } };
  return graph.put("index", wrapped, [
    value.files,
    value.symbols,
    value.guides,
    ...readerAttachmentRefs(wrapped),
  ]);
}
