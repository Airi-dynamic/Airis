import { serialize, deserialize } from "node:v8";
import { saveDemandInputIndex, openDemandInputIndex } from "./demand-input-index.mjs";
import { unitResultContent } from "../units/unit-reference.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import {
  demandContributions,
  demandContributionStore,
  pendingDemandOccurrences,
} from "./demand-contributions.mjs";
const PAGE_SIZE = 64,
  MAX_DOCUMENTS = 8,
  MAX_BYTES = 64 * 2 ** 20;
const records = new WeakMap(),
  directories = new Map(),
  captured = new WeakMap();
let residentBytes = 0;
const hash = /^[a-f0-9]{64}$/u;
const invalid = (message) => Object.assign(Error(message), { code: "DEVELOPMENT_DEMAND_INVALID" });
const positionOf = (part) =>
  part.kind === "ready"
    ? (part.result.block.sourcePosition ?? null)
    : part.kind === "pending"
      ? (part.sourcePosition ?? null)
      : null;
function content(part) {
  if (part.kind !== "ready") {
    if (part.kind === "pending")
      return { key: "pending:" + part.input, value: { kind: "pending", input: part.input } };
    // Literal shell content is small; it is not a payload-body read.
    return { key: serialize(part).toString("base64"), value: part };
  }
  const authority = unitResultContent(part.result),
    variant = part.result.semanticPage ?? null;
  let variants = authority && records.get(authority);
  const prior = variants?.find((item) => item.variant === variant);
  if (prior) return prior;
  const { ordinal: _ordinal, ...fields } = part.result;
  const result = { ...fields, block: { ...part.result.block, sourcePosition: null } };
  // Own all nested fields before freezing. Never certify caller mutation or
  // interpret a serialized flag as process-local proof.
  const value = immutable(deserialize(serialize({ kind: "ready", result })));
  const row = { key: value, value, variant };
  if (authority) {
    if (!variants) {
      variants = [];
      records.set(authority, variants);
    }
    if (variants.length >= 2) variants.shift();
    variants.push(row);
  }
  return row;
}
/** Paged producer directory. The content page excludes author positions; one
 * compact occurrence table restores them on cold reads. Unchanged pages keep
 * references without encoding, reading or writing their content again. */
export async function saveDemandPlan(store, value, { onWork } = {}) {
  if (demandContributions.has(value)) {
    const work = {
      documentContributionNodesWritten: 0,
      documentContributionBytesWritten: 0,
      documentContributionNodesReused: 0,
    };
    const graph = await demandContributionStore.persistContributions(store, value, work);
    if (graph) {
      const pending = [...pendingDemandOccurrences(value)];
      const inputs = await saveDemandInputIndex(store, pending, work, {
        identity: value.document + "\0" + value.implementation,
      });
      const bytes = serialize({ version: 5, kind: "demand-contribution-directory", graph, inputs });
      const body = await store.put(bytes);
      onWork?.({
        demandDirectoryNodesWritten: work.documentContributionNodesWritten,
        demandDirectoryNodesReused: work.documentContributionNodesReused,
        demandDirectoryEncodedBytes: work.documentContributionBytesWritten + bytes.length,
        demandDirectoryOccurrenceBytes: bytes.length,
        ...Object.fromEntries(Object.entries(work).filter(([name]) => name.startsWith("demandInputIndex"))),
      });
      return { body, value, pendingInputs: pending.map((row) => row[1]) };
    }
  }
  const identity = store.root + "\0" + value.document + "\0" + value.implementation;
  const before = directories.get(identity),
    pages = [],
    kept = [];
  const positions = value.parts.map(positionOf);
  const ordinals = value.parts.map((part) => (part.kind === "ready" ? (part.result.ordinal ?? null) : null));
  const work = {
    demandDirectoryPagesWritten: 0,
    demandDirectoryPagesReused: 0,
    demandDirectoryEncodedBytes: 0,
    demandDirectoryOccurrenceBytes: 0,
  };
  let charge = 0;
  for (let at = 0; at < value.parts.length; at += PAGE_SIZE) {
    const rows = value.parts.slice(at, at + PAGE_SIZE).map(content),
      old = before?.pages[pages.length];
    if (old && old.keys.length === rows.length && old.keys.every((key, i) => key === rows[i].key)) {
      pages.push(old.reference);
      kept.push(old);
      charge += old.bytes * 4;
      work.demandDirectoryPagesReused++;
      continue;
    }
    const bytes = serialize({
      version: 1,
      kind: "demand-directory-page",
      parts: rows.map((row) => row.value),
    });
    const reference = { body: await store.put(bytes), count: rows.length, bytes: bytes.length };
    pages.push(reference);
    kept.push({ reference, keys: rows.map((row) => row.key), bytes: bytes.length });
    charge += bytes.length * 4;
    work.demandDirectoryEncodedBytes += bytes.length;
    work.demandDirectoryPagesWritten++;
  }
  const { parts: _parts, ...header } = value;
  const descriptor = { ...header, version: 2, count: value.parts.length, pages, positions, ordinals };
  const bytes = serialize(descriptor);
  work.demandDirectoryOccurrenceBytes = bytes.length;
  work.demandDirectoryEncodedBytes += bytes.length;
  const body = await store.put(bytes);
  // Publish retained metadata only after every directory byte is committed.
  // Failed attempts cannot become the next generation's reused references.
  if (before) {
    residentBytes -= before.charge;
    directories.delete(identity);
  }
  if (charge <= MAX_BYTES) {
    while (directories.size && (directories.size >= MAX_DOCUMENTS || residentBytes + charge > MAX_BYTES)) {
      const key = directories.keys().next().value,
        item = directories.get(key);
      residentBytes -= item.charge;
      directories.delete(key);
    }
    directories.set(identity, { pages: kept, charge });
    residentBytes += charge;
  }
  onWork?.(work);
  return {
    body,
    value,
    pendingInputs: value.parts.filter((part) => part.kind === "pending").map((part) => part.input),
  };
}
export const isCapturedDemandPlan = (reference, value) => captured.get(reference) === value;
export const capturedDemandPlan = (reference) => captured.get(reference);
export const releaseCapturedDemandPlan = (reference) => captured.delete(reference);
export function bindCapturedDemandPlan(reference, value, validate) {
  // Only the in-process capture binds this reference; worker/JSON copies still
  // read and validate every directory page. The root CAS object is checked even
  // for a native binding before this value can be borrowed.
  if (!demandContributions.has(value)) {
    validate(value, reference);
    value = immutable(value);
  }
  captured.set(reference, value);
}
export async function readDemandPlan(store, reference, bytes, { signal } = {}) {
  const native = captured.get(reference);
  if (native) return native;
  let header;
  try {
    header = deserialize(bytes);
  } catch {
    throw invalid("invalid draft encoding");
  }
  if (header?.version === 5 && header.kind === "demand-contribution-directory") {
    const work = { documentContributionNodesRead: 0, documentContributionBytesRead: 0 };
    signal?.throwIfAborted();
    const value = await demandContributionStore.readContributions(store, header.graph, work, { signal });
    signal?.throwIfAborted();
    if (value.document !== reference.document || value.sourceDigest !== reference.sourceDigest)
      throw invalid("draft graph identity mismatch");
    const inputs = await openDemandInputIndex(
      store,
      header.inputs,
      demandContributions.native(value).root.count,
      work,
      { signal },
    );
    await inputs.verify([...pendingDemandOccurrences(value)], { signal });
    return value;
  }
  if (header?.version === 1) return header;
  if (
    header?.version !== 2 ||
    !Number.isSafeInteger(header.count) ||
    header.count < 0 ||
    !Array.isArray(header.pages) ||
    !Array.isArray(header.positions) ||
    !Array.isArray(header.ordinals) ||
    header.positions.length !== header.count ||
    header.ordinals.length !== header.count ||
    header.pages.length !== Math.ceil(header.count / PAGE_SIZE)
  )
    throw invalid("invalid paged draft directory");
  const parts = [];
  for (const [index, page] of header.pages.entries()) {
    signal?.throwIfAborted();
    const expected = Math.min(PAGE_SIZE, header.count - index * PAGE_SIZE);
    if (
      !hash.test(page?.body ?? "") ||
      page.count !== expected ||
      !Number.isSafeInteger(page.bytes) ||
      page.bytes < 0
    )
      throw invalid("invalid draft directory page identity");
    const payload = await store.get(page.body);
    if (!payload || payload.length !== page.bytes) throw invalid("missing or corrupt draft directory page");
    let value;
    try {
      value = deserialize(payload);
    } catch {
      throw invalid("invalid draft directory page encoding");
    }
    if (
      value?.version !== 1 ||
      value.kind !== "demand-directory-page" ||
      !Array.isArray(value.parts) ||
      value.parts.length !== expected
    )
      throw invalid("invalid draft directory page");
    for (const part of value.parts) {
      const position = header.positions[parts.length],
        ordinal = header.ordinals[parts.length];
      if (ordinal !== null && (!Number.isSafeInteger(ordinal) || ordinal < 0))
        throw invalid("invalid draft occurrence ordinal");
      if (
        position !== null &&
        (!position ||
          !["start", "end"].every(
            (side) =>
              position[side] &&
              Number.isSafeInteger(position[side].offset) &&
              position[side].offset >= 0 &&
              Number.isSafeInteger(position[side].line) &&
              position[side].line >= 1 &&
              Number.isSafeInteger(position[side].column) &&
              position[side].column >= 1,
          ) ||
          position.start.offset > position.end.offset)
      )
        throw invalid("invalid draft author position");
      if (part?.kind === "ready")
        parts.push({
          ...part,
          result: {
            ...part.result,
            ...(ordinal === null ? {} : { ordinal }),
            block: { ...part.result?.block, sourcePosition: position },
          },
        });
      else if (part?.kind === "pending") parts.push({ ...part, sourcePosition: position });
      else if (part?.kind === "literal" && position === null) parts.push(part);
      else throw invalid("invalid draft directory member");
    }
  }
  const { pages: _pages, positions: _positions, ordinals: _ordinals, count: _count, ...value } = header;
  return { ...value, version: 1, parts };
}

/** Open the same accepted plan for scoped consumers. A transported graph has
 * no native tree authority: only the requested occurrence/source paths are
 * decoded, and producer membership is proved before reading a task. */
export async function openDemandPlan(store, reference, bytes, { signal, maxBytes } = {}) {
  const native = captured.get(reference);
  let header;
  try {
    header = deserialize(bytes);
  } catch {
    throw invalid("invalid draft encoding");
  }
  if (header?.version === 5 && header.kind === "demand-contribution-directory") {
    const work = { documentContributionNodesRead: 0, documentContributionBytesRead: 0 };
    const graph = native
      ? {
          metadata: native,
          count: demandContributions.native(native).root.count,
          range: async (from, to, { signal } = {}) => {
            signal?.throwIfAborted();
            return [...demandContributions.contributions(native, from, to)];
          },
          materialize: async () => native,
        }
      : await demandContributionStore.openContributions(store, header.graph, work, { signal, maxBytes });
    if (
      graph.metadata.document !== reference.document ||
      graph.metadata.sourceDigest !== reference.sourceDigest
    )
      throw invalid("invalid draft pending directory");
    const inputs = await openDemandInputIndex(store, header.inputs, graph.count, work, { signal });
    return {
      value: graph.metadata,
      materialized: Boolean(native),
      count: graph.count,
      inputs,
      work,
      range: graph.range,
      verifyInput: async (input, options) => {
        const ordinals = await inputs.get(input, options);
        if (!ordinals) throw invalid("producer is outside the frozen plan");
        const rows = [];
        for (const ordinal of ordinals) {
          const [row] = await graph.range(ordinal, ordinal + 1, options);
          if (row?.part.kind !== "pending" || row.part.input !== input)
            throw invalid("producer membership differs from its frozen plan");
          rows.push(row);
        }
        return rows;
      },
      materialize: async (options) => {
        const value = await graph.materialize(options);
        await inputs.verify([...pendingDemandOccurrences(value)], options);
        return value;
      },
    };
  }
  const value = native ?? (await readDemandPlan(store, reference, bytes, { signal }));
  const capturedTree = demandContributions.native(value);
  const inputs = new Map();
  for (const [ordinal, input] of pendingDemandOccurrences(value)) {
    const ordinals = inputs.get(input) ?? [];
    ordinals.push(ordinal);
    inputs.set(input, ordinals);
  }
  return {
    value,
    materialized: true,
    count: capturedTree ? (capturedTree.root?.count ?? 0) : value.parts.length,
    inputs: {
      size: inputs.size,
      known: (input) => inputs.has(input),
      has: async (input) => inputs.has(input),
      keys: async () => [...inputs.keys()],
    },
    work: {},
    range: async (from, to, { signal } = {}) => {
      signal?.throwIfAborted();
      return [...demandContributions.contributions(value, from, to)];
    },
    verifyInput: async (input, { signal } = {}) => {
      signal?.throwIfAborted();
      const ordinals = inputs.get(input);
      if (!ordinals) throw invalid("producer is outside the frozen plan");
      return ordinals.flatMap((ordinal) => [
        ...demandContributions.contributions(value, ordinal, ordinal + 1),
      ]);
    },
    materialize: async () => value,
  };
}
