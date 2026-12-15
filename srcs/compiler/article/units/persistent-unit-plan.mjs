import { canonical, digest } from "../../storage/content-identity.mjs";
import { ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
import { validUnitDirectoryEntry } from "../catalog/unit-directory-entry.mjs";
import { captureDocumentPlan, isDocumentPlan } from "../../kernel/document-runtime.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { unitOrder } from "./unit-order.mjs";
import { captureUnitSymbols } from "../../symbols/reader/unit-symbol-contributions.mjs";
import { openUnitPlanStore } from "../../storage/storage-access.mjs";
import { persistentMeasuredSequence } from "../../storage/trees/persistent-measured-sequence.mjs";
import { ContentPublicationBuffer } from "../../content/content-publication-buffer.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import {
  storeDocumentPlanSections,
  readDocumentPlanSections,
} from "../../document/document-plan-sections.mjs";
const planReferences = new WeakMap();

const address = /^[a-f0-9]{64}$/u;
const written = new WeakMap();
const bad = () => Object.assign(Error("invalid persisted document plan node"), { code: "UNIT_PLAN_INVALID" });
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const rowState = (value) =>
  typeof value.syntaxKind !== "string"
    ? null
    : {
        syntaxKind: value.syntaxKind,
        lang: value.lang ?? null,
        kind: value.kind ?? null,
        groupId: value.groupId ?? null,
        groupStart: value.groupStart ?? null,
        groupEnd: value.groupEnd ?? null,
        partGap: value.partGap ?? 0,
        hasPart: value.partIndex !== undefined,
        allocations: value.allocations ?? null,
        input: value.input ?? null,
        producer: value.producer ?? null,
        symbolContexts: value.symbols?.contexts ?? 0,
      };
function validState(state) {
  return (
    state === null ||
    (state &&
      typeof state.syntaxKind === "string" &&
      [state.lang, state.kind, state.groupId].every((value) => value === null || typeof value === "string") &&
      ((state.groupStart === null && state.groupEnd === null) ||
        (Number.isSafeInteger(state.groupStart) &&
          Number.isSafeInteger(state.groupEnd) &&
          state.groupStart <= 0 &&
          state.groupEnd > 0)) &&
      integer(state.partGap) &&
      typeof state.hasPart === "boolean" &&
      integer(state.symbolContexts) &&
      (state.input === null || address.test(state.input)) &&
      (state.producer === null ||
        (state.producer &&
          address.test(state.producer.key) &&
          address.test(state.producer.context) &&
          integer(state.producer.ordinal))) &&
      (state.allocations === null ||
        (Array.isArray(state.allocations) &&
          state.allocations.every(
            (value) =>
              typeof value?.namespace === "string" &&
              typeof value.prefix === "string" &&
              integer(value.sequence) &&
              value.sequence > 0,
          ))))
  );
}
/** Durable occurrence order in the existing content store. Internal shared
 * nodes are encoded once; no serialized flag can restore an in-process proof. */
export async function persistUnitPlan(store, root, work, signal, { force = false } = {}) {
  if (!root) return null;
  signal?.throwIfAborted();
  const staged = new WeakMap();
  const binding = store.bindingIdentity ?? store.root;
  const publications = new ContentPublicationBuffer(store, {
    signal,
    onPublished: (entries, receipts, bytes) => {
      if ((store.bindingIdentity ?? store.root) !== binding) throw bad();
      work.unitPlanPublicationBatches = (work.unitPlanPublicationBatches ?? 0) + 1;
      work.unitPlanPublicationPeakBytes = Math.max(work.unitPlanPublicationPeakBytes ?? 0, bytes);
      work.unitPlanPublicationPeakObjects = Math.max(work.unitPlanPublicationPeakObjects ?? 0, entries.size);
      for (const { receipt: node, hash, bytes } of receipts) {
        let stores = written.get(node);
        if (!stores) {
          stores = new Map();
          written.set(node, stores);
        }
        if (stores.size >= 4) stores.delete(stores.keys().next().value);
        stores.set(binding, hash);
        staged.delete(node);
        work.unitPlanNodesWritten++;
        work.unitPlanBytesWritten += bytes;
      }
    },
  });
  const save = async (node) => {
    signal?.throwIfAborted();
    const known = !force && (written.get(node)?.get(binding) ?? staged.get(node));
    if (known) {
      work.unitPlanNodesReused++;
      return known;
    }
    const value = node.left
      ? {
          version: 3,
          kind: "branch",
          count: node.count,
          span: node.span,
          height: node.height,
          partSpan: node.partSpan ?? 0,
          partCount: node.partCount ?? 0,
          left: await save(node.left),
          right: await save(node.right),
        }
      : {
          version: 3,
          kind: "unit",
          count: 1,
          span: node.span,
          height: 1,
          partSpan: node.partSpan ?? 0,
          partCount: node.partCount ?? 0,
          state: rowState(node.value),
          gap: node.value.gap,
          length: node.value.length,
          ...(node.value.publicUnit
            ? { publicUnit: node.value.publicUnit, compilation: node.value.compilation ?? null }
            : {}),
          entry: node.value.entry
            ? { ...node.value.entry, block: { ...node.value.entry.block, sourcePosition: null } }
            : null,
        };
    if (!valid(value)) throw bad();
    const hash = await publications.append(canonical(value), node);
    if (!written.get(node)?.has(binding)) staged.set(node, hash);
    return hash;
  };
  // Addresses depend on canonical children, not their publication order. Keep
  // the existing wire bytes while removing one filesystem round trip per node
  // from the serial dependency chain. Started writes always drain on failure.
  const hash = await save(root);
  await publications.flush();
  signal?.throwIfAborted();
  return hash;
}
function valid(node) {
  if (
    !node ||
    node.version !== 3 ||
    !Number.isSafeInteger(node.span) ||
    node.span < 0 ||
    !Number.isSafeInteger(node.count) ||
    node.count < 1 ||
    !Number.isSafeInteger(node.height) ||
    node.height < 1 ||
    node.height > 64 ||
    !integer(node.partSpan) ||
    !integer(node.partCount) ||
    node.partCount > node.count
  )
    return false;
  if (node.kind === "branch")
    return node.count > 1 && node.height > 1 && address.test(node.left) && address.test(node.right);
  return (
    node.kind === "unit" &&
    node.count === 1 &&
    node.height === 1 &&
    Number.isSafeInteger(node.gap) &&
    node.gap >= 0 &&
    Number.isSafeInteger(node.length) &&
    node.length >= 0 &&
    node.span === node.gap + node.length &&
    validState(node.state) &&
    (node.state === null ||
      (node.partSpan === node.state.partGap && node.partCount === Number(node.state.hasPart))) &&
    (node.entry === null || validUnitDirectoryEntry(node.entry))
  );
}

/** The existing catalogue root is also the complete document-plan ordering.
 * Public metadata lives beside it in CAS, not in another position directory. */
export const isDocumentPlanReference = (value) =>
  [3, 4, 5].includes(value?.version) && address.test(value.root) && address.test(value.header);
export async function bindDocumentPlanReference(
  store,
  plan,
  tree,
  root,
  work = unitPlanWork(),
  baseline,
  { signal } = {},
) {
  const sectionsRoot = await storeDocumentPlanSections(store, plan.sections, signal);
  const header = {
    version: 5,
    planVersion: plan.version,
    document: plan.document,
    title: plan.title,
    sectionsRoot,
    ...(store.locator ? { objects: store.locator } : {}),
    ...(baseline ? { baseline } : {}),
  };
  const encoded = canonical(header);
  signal?.throwIfAborted();
  work.unitPlanSectionRecords = sectionsRoot.count;
  work.unitPlanHeaderBytes += Buffer.byteLength(encoded);
  const reference = Object.freeze({
    version: header.version,
    root,
    header: await (store.headerStore ?? store).put(encoded),
  });
  planReferences.set(plan, { store: store.root, objectStore: store, tree, header, reference });
  return reference;
}
export function releaseDocumentPlanTree(plan) {
  const native = planReferences.get(plan);
  if (native) native.tree = null;
}
export function documentPlanObjectLocator(store, plan) {
  const native = planReferences.get(plan);
  return native?.store === store.root ? native.objectStore?.locator : undefined;
}
export async function advanceDocumentPlanRoot(store, plan, root, { assertCurrent, signal } = {}) {
  const native = planReferences.get(plan);
  if (!native || native.store !== store.root || !address.test(root)) throw bad();
  let header = store.locator
    ? { ...native.header, version: native.header.version === 5 ? 5 : 4, objects: store.locator }
    : native.header;
  if (
    header.version === 5 &&
    (native.objectStore?.bindingIdentity ?? native.store) !== (store.bindingIdentity ?? store.root)
  )
    header = { ...header, sectionsRoot: await storeDocumentPlanSections(store, plan.sections, signal) };
  const reference = Object.freeze({
    ...native.reference,
    version: header.version,
    root,
    header: await (store.headerStore ?? store).put(canonical(header)),
  });
  assertCurrent?.();
  planReferences.set(plan, { ...native, objectStore: store, header, tree: null, reference });
  return reference;
}
export async function persistedDocumentPlan(
  store,
  plan,
  { force = false, signal, work = unitPlanWork() } = {},
) {
  const native = planReferences.get(plan);
  if (!native || native.store !== store.root) return null;
  if (force) {
    const selected = native.objectStore ?? store;
    const objects = selected.locator
      ? await openUnitPlanStore(store.root, selected.locator, {
          write: true,
          signal,
          headerStore: store.headerStore ?? store,
        })
      : selected;
    const root = native.tree
      ? await persistUnitPlan(objects, native.tree, work, signal, { force: true })
      : await new UnitPlanReader(objects, native.reference.root, work).verify(signal);
    if (
      native.header.version === 5 &&
      canonical(await storeDocumentPlanSections(objects, plan.sections, signal)) !==
        canonical(native.header.sectionsRoot)
    )
      throw bad();
    const header = await (store.headerStore ?? store).put(canonical(native.header));
    if (root !== native.reference.root || header !== native.reference.header) throw bad();
  }
  return native.reference;
}
export async function readDocumentPlanReference(store, reference, { signal, work = unitPlanWork() } = {}) {
  const directory = await openDocumentPlanReference(store, reference, { signal, work });
  return directory.complete({ signal });
}
/** An accepted public plan is a root/header plus an explicit range demand.
 * Opening it does not manufacture arrays of all units or compilation groups. */
export async function openDocumentPlanReference(store, reference, { signal, work = unitPlanWork() } = {}) {
  if (!isDocumentPlanReference(reference)) throw bad();
  signal?.throwIfAborted();
  const bytes = await store.get(reference.header);
  signal?.throwIfAborted();
  if (!bytes) throw bad();
  work.unitPlanBytesRead += bytes.length;
  work.unitPlanNodesRead++;
  let header;
  try {
    header = JSON.parse(bytes);
  } catch {
    throw bad();
  }
  if (
    header?.version !== reference.version ||
    ![1, 2].includes(header.planVersion) ||
    typeof header.document !== "string" ||
    !(header.title === null || typeof header.title === "string") ||
    (header.version === 5
      ? header.sections !== undefined || !logicalRangeRefValid(header.sectionsRoot)
      : !Array.isArray(header.sections))
  )
    throw bad();
  if (
    !isDocumentPlan({
      version: header.planVersion,
      document: header.document,
      title: header.title,
      sections: header.version === 5 ? [] : header.sections,
      units: [],
      ...(header.planVersion === 2 ? { compilationUnits: [] } : {}),
    })
  )
    throw bad();
  if (
    header.baseline !== undefined &&
    (!address.test(header.baseline?.generation) ||
      !address.test(header.baseline?.dependencies) ||
      !header.baseline.citationOutputs ||
      typeof header.baseline.citationOutputs !== "object" ||
      Array.isArray(header.baseline.citationOutputs) ||
      Object.values(header.baseline.citationOutputs).some((value) => !address.test(value)))
  )
    throw bad();
  if (header.version === 3 && header.objects !== undefined) throw bad();
  const objects =
    header.version === 4 || (header.version === 5 && header.objects !== undefined)
      ? await openUnitPlanStore(store.root, header.objects, {
          signal,
          onObject: store.onPlanObject,
          headerStore: store,
        })
      : store;
  const binding = objects.bindingIdentity ?? objects.root;
  const reader = new UnitPlanReader(objects, reference.root, work),
    root = await reader.node(reference.root);
  signal?.throwIfAborted();
  const sectionStore = {
    get: async (hash) => {
      const bytes = await objects.get(hash);
      work.unitPlanSectionPagesRead = (work.unitPlanSectionPagesRead ?? 0) + 1;
      work.unitPlanSectionBytesRead = (work.unitPlanSectionBytesRead ?? 0) + (bytes?.length ?? 0);
      return bytes;
    },
  };
  const sectionRows = async function* (options = {}) {
    const sectionSignal = options.signal ?? signal;
    sectionSignal?.throwIfAborted();
    try {
      if (header.version === 5) {
        for await (const section of readDocumentPlanSections(sectionStore, header.sectionsRoot, {
          ...options,
          signal: sectionSignal,
        })) {
          if (
            !isDocumentPlan({
              version: header.planVersion,
              document: header.document,
              title: header.title,
              sections: [section],
              units: [],
              ...(header.planVersion === 2 ? { compilationUnits: [] } : {}),
            })
          )
            throw bad();
          yield section;
        }
      } else {
        const { from = 0, to = header.sections.length } = options;
        if (!integer(from) || !integer(to) || to < from || to > header.sections.length) throw bad();
        for (let index = from; index < to; index++) {
          sectionSignal?.throwIfAborted();
          yield header.sections[index];
        }
      }
    } catch (error) {
      if (error.code === "LOGICAL_RANGE_UNAVAILABLE" || error instanceof SyntaxError) throw bad();
      throw error;
    }
  };
  const readSections = async (options = {}) => {
    const sections = [];
    for await (const section of sectionRows(options)) sections.push(section);
    return sections;
  };
  const range = async (from, to, options = {}) => {
    const rows = await reader.range(from, to, options.signal ?? signal, options.onNode),
      units = [],
      groups = [];
    for (const { node, offset } of rows) {
      if (!node.publicUnit || typeof node.publicUnit.positioned !== "boolean") throw bad();
      const { positioned, ...unit } = node.publicUnit;
      units.push({
        ...unit,
        start: positioned ? offset + node.gap : null,
        end: positioned ? offset + node.gap + node.length : null,
      });
      if (node.compilation) groups.push(node.compilation);
    }
    return { units, groups, rows };
  };
  const completeState = async (options = {}) => {
    const topology = options.restoreOrder ? new Map() : null;
    const { units, groups, rows } = await range(0, root.count, {
      ...options,
      ...(topology ? { onNode: (body, node) => topology.set(body, node) } : {}),
    });
    const sections = await readSections(options);
    let plan;
    try {
      plan = captureDocumentPlan({
        version: header.planVersion,
        document: header.document,
        title: header.title,
        sections,
        units,
        ...(header.planVersion === 2 ? { compilationUnits: groups } : {}),
      });
    } catch {
      throw bad();
    }
    let order;
    if (topology) {
      const restore = (body, ordinal = 0) => {
        (options.signal ?? signal)?.throwIfAborted();
        const node = topology.get(body);
        if (!node) throw bad();
        let current;
        if (node.kind === "branch") {
          const left = restore(node.left, ordinal),
            right = restore(node.right, ordinal + left.count);
          current = unitOrder.restoreBranch(left, right);
        } else
          current = unitOrder.restoreLeaf({
            ...rows[ordinal].value,
            symbols: captureUnitSymbols(rows[ordinal].value.entry, rows[ordinal].value.symbolContexts),
          });
        if (
          ["count", "span", "height", "partSpan", "partCount"].some((key) => current[key] !== node[key]) ||
          (node.kind === "unit" && canonical(rowState(current.value)) !== canonical(node.state))
        )
          throw bad();
        // This exact node was read and validated from this destination CAS. A
        // subsequent splice inherits its address just like a node written here.
        let stores = written.get(current);
        if (!stores) {
          stores = new Map();
          written.set(current, stores);
        }
        stores.set(binding, body);
        return current;
      };
      order = restore(reference.root);
      planReferences.set(plan, { store: store.root, objectStore: objects, tree: order, header, reference });
    }
    return { plan, rows, ...(order ? { order } : {}) };
  };
  return Object.freeze({
    header: Object.freeze(header),
    count: root.count,
    range,
    reader,
    sectionRows,
    readSections,
    completeState,
    async complete(options = {}) {
      return (await completeState(options)).plan;
    },
  });
}

export function unitPlanWork() {
  return {
    unitPlanNodesWritten: 0,
    unitPlanBytesWritten: 0,
    unitPlanNodesReused: 0,
    unitPlanHeaderBytes: 0,
    unitPlanNodesRead: 0,
    unitPlanBytesRead: 0,
    unitPlanEntriesInherited: 0,
    unitPlanInvalid: 0,
  };
}

function unitPlanRow(node, ordinal, offset, partPrefix) {
  const state = node.state;
  return {
    ordinal,
    offset,
    node,
    value: {
      gap: node.gap,
      length: node.length,
      entry: node.entry,
      publicUnit: node.publicUnit,
      compilation: node.compilation,
      ...(state
        ? {
            syntaxKind: state.syntaxKind,
            lang: state.lang ?? undefined,
            kind: state.kind ?? undefined,
            groupId: state.groupId ?? undefined,
            ...(state.groupStart !== null
              ? {
                  groupStart: state.groupStart,
                  groupEnd: state.groupEnd,
                  groupFrom: ordinal + state.groupStart,
                  groupTo: ordinal + state.groupEnd,
                }
              : {}),
            partGap: state.partGap,
            ...(state.hasPart ? { partIndex: partPrefix + state.partGap } : {}),
            allocations: state.allocations ?? undefined,
            input: state.input ?? undefined,
            producer: state.producer ?? undefined,
            symbolContexts: state.symbolContexts,
          }
        : {}),
    },
  };
}

export class UnitPlanReader {
  #residentBytes = 0;
  constructor(store, reference, work) {
    this.store = store;
    this.reference = reference;
    this.work = work;
    this.nodes = new Map();
  }
  async node(hash) {
    const known = this.nodes.get(hash);
    if (known) {
      this.nodes.delete(hash);
      this.nodes.set(hash, known);
      return known.node;
    }
    const bytes = await this.store.get(hash);
    this.work.unitPlanNodesRead++;
    this.work.unitPlanBytesRead += bytes?.length ?? 0;
    if (!bytes) throw bad();
    let node;
    try {
      node = JSON.parse(bytes);
    } catch {
      throw bad();
    }
    if (!valid(node)) throw bad();
    // A count limit alone allows 1,024 arbitrarily large directory records.
    // Oversize nodes remain valid borrowed values, without a resident copy.
    const charge = bytes.length * 4 + 256,
      raced = this.nodes.get(hash);
    if (raced) return raced.node;
    if (charge <= 4 * 2 ** 20) {
      while (this.nodes.size && (this.nodes.size >= 1024 || this.#residentBytes + charge > 4 * 2 ** 20)) {
        const first = this.nodes.keys().next().value;
        this.#residentBytes -= this.nodes.get(first).bytes;
        this.nodes.delete(first);
      }
      this.nodes.set(hash, { node, bytes: charge });
      this.#residentBytes += charge;
      this.work.unitPlanPeakResidentBytes = Math.max(
        this.work.unitPlanPeakResidentBytes ?? 0,
        this.#residentBytes,
      );
    }
    return node;
  }
  validateChildren(node, left, right) {
    if (
      node.count !== left.count + right.count ||
      node.span !== left.span + right.span ||
      node.partSpan !== left.partSpan + right.partSpan ||
      node.partCount !== left.partCount + right.partCount ||
      node.height !== 1 + Math.max(left.height, right.height) ||
      Math.abs(left.height - right.height) > 1
    )
      throw bad();
    return [left, right];
  }
  async children(node) {
    const [left, right] = await Promise.all([this.node(node.left), this.node(node.right)]);
    return this.validateChildren(node, left, right);
  }
  async verify(signal) {
    const verified = new Set();
    const walk = async (hash, node, depth = 0) => {
      signal?.throwIfAborted();
      if (depth > 64) throw bad();
      if (verified.delete(hash)) {
        verified.add(hash);
        return;
      }
      if (node.kind === "branch") {
        const [left, right] = await this.children(node);
        await walk(node.left, left, depth + 1);
        await walk(node.right, right, depth + 1);
      }
      // Shared subtrees may skip completed validation. This acceleration is
      // bounded independently of the number of nodes in a cold closure walk.
      if (verified.size >= 1024) verified.delete(verified.values().next().value);
      verified.add(hash);
    };
    await walk(this.reference, await this.node(this.reference));
    return this.reference;
  }
  async range(from, to, signal, onNode) {
    signal?.throwIfAborted();
    const root = await this.node(this.reference),
      rows = [];
    if (!integer(from) || !integer(to) || from > to || to > root.count) throw bad();
    // Only the frontier owns IO permits. Recursion never holds a permit while
    // waiting for children, and each range still opens only intersecting paths
    // plus the siblings required to validate their parent summaries.
    let frontier = [{ node: root, ordinal: 0, offset: 0, partPrefix: 0, depth: 0, body: this.reference }];
    while (frontier.length) {
      const branches = [];
      for (const current of frontier) {
        const { node, ordinal, offset, partPrefix, depth, body } = current;
        signal?.throwIfAborted();
        if (depth > 64) throw bad();
        if (ordinal >= to || ordinal + node.count <= from) continue;
        onNode?.(body, node, ordinal);
        if (node.kind === "branch") {
          branches.push(current);
          continue;
        }
        rows.push(unitPlanRow(node, ordinal, offset, partPrefix));
      }
      const addresses = branches.flatMap(({ node }) => [node.left, node.right]);
      let children;
      try {
        children = await mapPool(addresses, ioConcurrency(addresses.length), (hash) => {
          signal?.throwIfAborted();
          return this.node(hash);
        });
      } catch (error) {
        // The execution adapter aggregates failures; callers retain the original
        // missing/corrupt-node and cancellation semantics of this reader.
        signal?.throwIfAborted();
        throw error instanceof AggregateError ? error.errors[0] : error;
      }
      signal?.throwIfAborted();
      frontier = [];
      for (const [index, current] of branches.entries()) {
        const { node, ordinal, offset, partPrefix, depth } = current;
        const [left, right] = this.validateChildren(node, children[index * 2], children[index * 2 + 1]);
        if (ordinal < to && ordinal + left.count > from)
          frontier.push({ node: left, ordinal, offset, partPrefix, depth: depth + 1, body: node.left });
        const next = ordinal + left.count;
        if (next < to && next + right.count > from)
          frontier.push({
            node: right,
            ordinal: next,
            offset: offset + left.span,
            partPrefix: partPrefix + left.partSpan,
            depth: depth + 1,
            body: node.right,
          });
      }
    }
    signal?.throwIfAborted();
    rows.sort((a, b) => a.ordinal - b.ordinal);
    return rows;
  }
  /** Resolve exact authored starts in one bounded frontier. Distant offsets
   * do not expand to the intervening document range. Rows are candidates;
   * callers still bind their current occurrence and content independently. */
  async offsets(requested, signal) {
    signal?.throwIfAborted();
    if (!Array.isArray(requested) || requested.some((value) => !integer(value))) throw bad();
    const wanted = [...new Set(requested)].sort((a, b) => a - b),
      rows = new Map();
    if (!wanted.length) return rows;
    const root = await this.node(this.reference);
    if (wanted.at(-1) > root.span) throw bad();
    let frontier = [
      { node: root, ordinal: 0, offset: 0, partPrefix: 0, depth: 0, from: 0, to: wanted.length },
    ];
    while (frontier.length) {
      const branches = [];
      for (const current of frontier) {
        const { node, ordinal, offset, partPrefix, depth, from, to } = current;
        signal?.throwIfAborted();
        if (depth > 64) throw bad();
        if (node.kind === "branch") {
          branches.push(current);
          continue;
        }
        const start = offset + node.gap;
        for (let at = from; at < to; at++)
          if (wanted[at] === start) rows.set(start, unitPlanRow(node, ordinal, offset, partPrefix));
      }
      const addresses = branches.flatMap(({ node }) => [node.left, node.right]);
      let children;
      try {
        children = await mapPool(addresses, ioConcurrency(addresses.length), (hash) => {
          signal?.throwIfAborted();
          return this.node(hash);
        });
      } catch (error) {
        signal?.throwIfAborted();
        throw error instanceof AggregateError ? error.errors[0] : error;
      }
      signal?.throwIfAborted();
      frontier = [];
      for (const [index, current] of branches.entries()) {
        const { node, ordinal, offset, partPrefix, depth, from, to } = current;
        const [left, right] = this.validateChildren(node, children[index * 2], children[index * 2 + 1]);
        const boundary = offset + left.span;
        let lo = from,
          hi = to;
        while (lo < hi) {
          const middle = (lo + hi) >>> 1;
          if (wanted[middle] < boundary) lo = middle + 1;
          else hi = middle;
        }
        if (from < lo)
          frontier.push({ node: left, ordinal, offset, partPrefix, depth: depth + 1, from, to: lo });
        if (lo < to)
          frontier.push({
            node: right,
            ordinal: ordinal + left.count,
            offset: boundary,
            partPrefix: partPrefix + left.partSpan,
            depth: depth + 1,
            from: lo,
            to,
          });
      }
    }
    signal?.throwIfAborted();
    return rows;
  }
  /** Resolve exact delivery-part owners without authored source positions.
   * partSpan is additive and may include literal gaps; hasPart distinguishes
   * actual owners from zero-span syntax leaves at the same part boundary. */
  async parts(requested, signal) {
    signal?.throwIfAborted();
    if (!Array.isArray(requested) || requested.some((value) => !integer(value))) throw bad();
    const wanted = [...new Set(requested)].sort((a, b) => a - b),
      rows = new Map();
    if (!wanted.length) return rows;
    const root = await this.node(this.reference);
    const split = (from, to, boundary, inclusive) => {
      let lo = from,
        hi = to;
      while (lo < hi) {
        const middle = (lo + hi) >>> 1;
        if (wanted[middle] < boundary || (inclusive && wanted[middle] === boundary)) lo = middle + 1;
        else hi = middle;
      }
      return lo;
    };
    let frontier = [
      { node: root, ordinal: 0, offset: 0, partPrefix: 0, depth: 0, from: 0, to: wanted.length },
    ];
    while (frontier.length) {
      const branches = [];
      for (const current of frontier) {
        const { node, ordinal, offset, partPrefix, depth, from, to } = current;
        signal?.throwIfAborted();
        if (depth > 64) throw bad();
        if (!node.partCount || wanted[from] > partPrefix + node.partSpan || wanted[to - 1] < partPrefix)
          continue;
        if (node.kind === "branch") {
          branches.push(current);
          continue;
        }
        const row = unitPlanRow(node, ordinal, offset, partPrefix),
          partIndex = row.value.partIndex;
        const at = partIndex === undefined ? to : split(from, to, partIndex, false);
        if (at < to && wanted[at] === partIndex) {
          if (rows.has(partIndex)) throw bad();
          rows.set(partIndex, row);
        }
      }
      const addresses = branches.flatMap(({ node }) => [node.left, node.right]);
      let children;
      try {
        children = await mapPool(addresses, ioConcurrency(addresses.length), (hash) => {
          signal?.throwIfAborted();
          return this.node(hash);
        });
      } catch (error) {
        signal?.throwIfAborted();
        throw error instanceof AggregateError ? error.errors[0] : error;
      }
      signal?.throwIfAborted();
      frontier = [];
      for (const [index, current] of branches.entries()) {
        const { node, ordinal, offset, partPrefix, depth, from, to } = current;
        const [left, right] = this.validateChildren(node, children[index * 2], children[index * 2 + 1]);
        const boundary = partPrefix + left.partSpan,
          leftTo = split(from, to, boundary, true),
          rightFrom = split(from, to, boundary, false);
        // A zero part gap can place a genuine owner exactly on either boundary.
        // Visit both sides there; a duplicate owner is an invalid candidate proof.
        if (left.partCount && from < leftTo)
          frontier.push({ node: left, ordinal, offset, partPrefix, depth: depth + 1, from, to: leftTo });
        if (right.partCount && rightFrom < to)
          frontier.push({
            node: right,
            ordinal: ordinal + left.count,
            offset: offset + left.span,
            partPrefix: boundary,
            depth: depth + 1,
            from: rightFrom,
            to,
          });
      }
    }
    signal?.throwIfAborted();
    return rows;
  }
  /** Accept selected producers against the exact stored pending rows. Branch
   * summaries and occurrence placement remain unchanged; only reached paths
   * are decoded and rewritten. The caller publishes the resulting root. */
  async acceptProduced(updates, signal) {
    signal?.throwIfAborted();
    const root = await this.node(this.reference),
      changes = new Map(),
      pending = new Map();
    for (const update of updates) {
      if (
        !integer(update?.ordinal) ||
        update.ordinal >= root.count ||
        changes.has(update.ordinal) ||
        !address.test(update.input) ||
        !validUnitDirectoryEntry(update.entry)
      )
        throw bad();
      changes.set(update.ordinal, update);
    }
    const ordinals = [...changes.keys()].sort((a, b) => a - b);
    const walk = async (hash, node, base, from, to) => {
      signal?.throwIfAborted();
      if (from === to) {
        this.work.unitPlanNodesReused++;
        return hash;
      }
      let value;
      if (node.kind === "branch") {
        const [left, right] = await this.children(node),
          boundary = base + left.count;
        let split = from;
        while (split < to && ordinals[split] < boundary) split++;
        value = {
          ...node,
          left: await walk(node.left, left, base, from, split),
          right: await walk(node.right, right, boundary, split, to),
        };
      } else {
        const update = changes.get(base),
          producer = node.state?.producer;
        if (
          to - from !== 1 ||
          !producer ||
          node.state.input !== update.input ||
          producer.key !== update.entry.key ||
          producer.context !== update.entry.context ||
          canonical(node.state.allocations ?? []) !== canonical(update.entry.allocations)
        )
          throw bad();
        value = {
          ...node,
          state: {
            ...node.state,
            input: null,
            producer: null,
            symbolContexts: update.entry.symbolContexts ?? node.state.symbolContexts,
          },
          entry: { ...update.entry, block: { ...update.entry.block, sourcePosition: null } },
        };
      }
      if (!valid(value)) throw bad();
      const bytes = canonical(value),
        next = this.store.putMany ? digest(bytes) : await this.store.put(bytes);
      if (this.store.putMany) pending.set(next, bytes);
      signal?.throwIfAborted();
      this.work.unitPlanNodesWritten++;
      this.work.unitPlanBytesWritten += Buffer.byteLength(bytes);
      return next;
    };
    const next = await walk(this.reference, root, 0, 0, ordinals.length);
    if (pending.size) await this.store.putMany(pending);
    signal?.throwIfAborted();
    return next;
  }
  /** A closed prose producer replaces one row; relative group/part placement
   * and occurrence allocation stay identical. Source span is measured, so no
   * suffix row is rewritten. This grants no prepared-page authority. */
  async replaceParagraph(ordinal, length, entry, signal) {
    if (!integer(ordinal) || !integer(length) || !validUnitDirectoryEntry(entry)) throw bad();
    const root = await this.node(this.reference);
    if (ordinal >= root.count) throw bad();
    const pending = new Map();
    const walk = async (body, node, index, depth = 0) => {
      signal?.throwIfAborted();
      if (depth > 64) throw bad();
      let value;
      if (node.kind === "branch") {
        const [left, right] = await this.children(node),
          goLeft = index < left.count;
        const changed = await walk(
          goLeft ? node.left : node.right,
          goLeft ? left : right,
          goLeft ? index : index - left.count,
          depth + 1,
        );
        value = {
          ...node,
          [goLeft ? "left" : "right"]: changed.body,
          span: goLeft ? changed.node.span + right.span : left.span + changed.node.span,
        };
        this.work.unitPlanNodesReused++;
      } else {
        const state = node.state,
          old = node.entry;
        if (
          index !== 0 ||
          state?.syntaxKind !== "paragraph" ||
          state.lang !== null ||
          state.kind !== "block" ||
          state.groupStart !== 0 ||
          state.groupEnd !== 1 ||
          state.input !== old?.block.input ||
          state.producer !== null ||
          state.symbolContexts !== 0 ||
          !old ||
          Object.keys(old.symbolOutputs).length ||
          (entry.symbolContexts ?? 0) !== 0 ||
          Object.keys(entry.symbolOutputs).length ||
          canonical(old.allocations) !== canonical(entry.allocations) ||
          old.context !== entry.context ||
          !node.publicUnit?.positioned
        )
          throw bad();
        value = {
          ...node,
          length,
          span: node.gap + length,
          state: { ...state, input: entry.block.input },
          entry: { ...entry, block: { ...entry.block, sourcePosition: null } },
        };
      }
      if (!valid(value)) throw bad();
      const bytes = canonical(value),
        hash = digest(bytes);
      pending.set(hash, bytes);
      this.work.unitPlanNodesWritten++;
      this.work.unitPlanBytesWritten += Buffer.byteLength(bytes);
      return { body: hash, node: value };
    };
    const result = await walk(this.reference, root, ordinal);
    if (this.store.putMany) await this.store.putMany(pending);
    else
      await mapBoundedIO(
        [...pending.values()],
        ioConcurrency(pending.size),
        async (bytes) => {
          signal?.throwIfAborted();
          await this.store.put(bytes);
        },
        { signal },
      );
    signal?.throwIfAborted();
    return result.body;
  }
  /** Closed plain producers replace one accepted anchor with their real
   * relative source/part order. Untouched suffix records keep their addresses. */
  async spliceParagraphs(ordinal, rows, { partShift, signal } = {}) {
    if (!integer(ordinal) || !Array.isArray(rows) || !rows.length || !Number.isSafeInteger(partShift))
      throw bad();
    const [old] = await this.range(ordinal, ordinal + 1, signal),
      pending = new Map();
    if (
      !old ||
      old.value.syntaxKind !== "paragraph" ||
      old.value.kind !== "block" ||
      old.value.groupFrom !== ordinal ||
      old.value.groupTo !== ordinal + 1 ||
      !old.node.entry ||
      old.node.entry.allocations.length ||
      Object.keys(old.node.entry.symbolOutputs).length ||
      old.node.state.producer
    )
      throw bad();
    const save = async (value) => {
      if (!valid(value)) throw bad();
      const bytes = canonical(value),
        body = digest(bytes);
      pending.set(body, bytes);
      this.work.unitPlanNodesWritten++;
      this.work.unitPlanBytesWritten += Buffer.byteLength(bytes);
      return { body, value };
    };
    const sequence = persistentMeasuredSequence({
      signal,
      unavailable: bad,
      read: async (body) => (pending.has(body) ? JSON.parse(pending.get(body)) : this.node(body)),
      validateChildren: (parent, left, right) => this.validateChildren(parent, left, right),
      branch: (left, right) =>
        save({
          version: 3,
          kind: "branch",
          count: left.value.count + right.value.count,
          height: 1 + Math.max(left.value.height, right.value.height),
          span: left.value.span + right.value.span,
          partSpan: left.value.partSpan + right.value.partSpan,
          partCount: left.value.partCount + right.value.partCount,
          left: left.body,
          right: right.body,
        }),
    });
    const [before, rest] = await sequence.split(await sequence.open(this.reference), ordinal),
      [cut, tail] = await sequence.split(rest, 1),
      leaves = [];
    let cursor = before?.value.partSpan ?? 0;
    for (const row of rows) {
      const partGap = row.partIndex - cursor;
      if (
        !integer(partGap) ||
        !integer(row.gap) ||
        !integer(row.length) ||
        !validUnitDirectoryEntry(row.entry) ||
        row.entry.allocations.length ||
        Object.keys(row.entry.symbolOutputs).length ||
        (row.entry.symbolContexts ?? 0) ||
        row.publicUnit?.kind !== "paragraph" ||
        row.compilation?.kind !== "block"
      )
        throw bad();
      const state = {
        ...old.node.state,
        groupId: row.compilation.id,
        groupStart: 0,
        groupEnd: 1,
        partGap,
        hasPart: true,
        input: row.entry.block.input,
        allocations: [],
        producer: null,
        symbolContexts: 0,
      };
      leaves.push(
        await save({
          ...old.node,
          gap: row.gap,
          length: row.length,
          span: row.gap + row.length,
          partSpan: partGap,
          partCount: 1,
          state,
          publicUnit: row.publicUnit,
          compilation: row.compilation,
          entry: { ...row.entry, block: { ...row.entry.block, sourcePosition: null } },
        }),
      );
      cursor = row.partIndex;
    }
    let after = tail;
    if (after?.value.partCount) {
      let node = after,
        index = 0,
        parts = 0;
      while (node.value.left) {
        const [left, right] = await sequence.children(node);
        if (left.value.partCount) node = left;
        else {
          parts += left.value.partSpan;
          index += left.value.count;
          node = right;
        }
      }
      const partGap =
        (before?.value.partSpan ?? 0) + cut.value.partSpan + parts + node.value.partSpan + partShift - cursor;
      if (!integer(partGap)) throw bad();
      if (partGap !== node.value.partSpan) {
        const replacement = await save({
            ...node.value,
            partSpan: partGap,
            state: { ...node.value.state, partGap },
          }),
          [prefix, next] = await sequence.split(after, index),
          [, suffix] = await sequence.split(next, 1);
        after = await sequence.join(await sequence.join(prefix, replacement), suffix);
      }
    }
    const root = await sequence.join(await sequence.join(before, await sequence.capture(leaves)), after);
    if (this.store.putMany) await this.store.putMany(pending);
    else
      await mapBoundedIO(
        [...pending.values()],
        ioConcurrency(pending.size),
        (bytes) => this.store.put(bytes),
        { signal },
      );
    signal?.throwIfAborted();
    return root.body;
  }
  async ordinalAtOffset(offset, signal) {
    if (!integer(offset)) throw bad();
    let node = await this.node(this.reference),
      base = 0,
      ordinal = 0;
    for (let depth = 0; depth <= 64; depth++) {
      signal?.throwIfAborted();
      if (node.kind === "unit") return base + node.gap === offset ? ordinal : null;
      const [left, right] = await this.children(node);
      if (offset < base + left.span) node = left;
      else {
        base += left.span;
        ordinal += left.count;
        node = right;
      }
    }
    throw bad();
  }
  async entryAt(offset, key, signal) {
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    let hash = this.reference,
      base = 0;
    try {
      for (let depth = 0; depth < 64; depth++) {
        signal?.throwIfAborted();
        const node = await this.node(hash);
        signal?.throwIfAborted();
        if (node.kind === "unit") {
          if (base + node.gap !== offset || node.entry?.key !== key) return null;
          this.work.unitPlanEntriesInherited++;
          return node.entry;
        }
        const [left] = await this.children(node);
        if (offset < base + left.span) hash = node.left;
        else {
          base += left.span;
          hash = node.right;
        }
      }
      throw bad();
    } catch (error) {
      if (error.code !== "UNIT_PLAN_INVALID") throw error;
      this.work.unitPlanInvalid++;
      return null;
    }
  }
}
