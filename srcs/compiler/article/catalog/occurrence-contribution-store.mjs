import { canonical, digest } from "../../storage/content-identity.mjs";
import { absolutePoint, relativePoint } from "../../source/bindings/source-position.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { visitPersistentGraph } from "../../execution/graph/persistent-graph-access.mjs";
import { persistentMeasuredSequence } from "../../storage/trees/persistent-measured-sequence.mjs";
import { readProseInsertion, sourceMeasure } from "../../document/syntax/prose-range.mjs";
import { ContentPublicationBuffer, publishContentBatch } from "../../content/content-publication-buffer.mjs";

const hash = /^[a-f0-9]{64}$/u;
const nodeAddresses = new WeakMap();
// Only written or validated decoded nodes acquire this identity. A transported
// field cannot authenticate an in-memory subtree or its prepared products.
export const contributionNodeAddress = (node) => node && nodeAddresses.get(node);
export function contributionStore({
  nativeContributionTree,
  restoreContributionTree,
  deliveryContent,
  isSemanticPart,
  validMetadata,
  withoutPosition,
  withPosition,
  errorCode,
  leafSummary = () => ({}),
  branchSummary = () => ({}),
}) {
  const written = new WeakMap();
  const bad = () => Object.assign(Error("invalid occurrence contribution graph"), { code: errorCode });
  const integer = (value) => Number.isSafeInteger(value) && value >= 0;
  const measure = (value) => value && integer(value.offset) && integer(value.lines) && integer(value.column);
  const join = (a, b) => ({
    offset: a.offset + b.offset,
    lines: a.lines + b.lines,
    column: b.lines ? b.column : a.column + b.column,
  });
  const sameMeasure = (a, b) => a.offset === b.offset && a.lines === b.lines && a.column === b.column;
  const point = (value) => ({ offset: value.offset, line: value.lines + 1, column: value.column + 1 });
  const validPoint = (value) =>
    value &&
    integer(value.offset) &&
    Number.isSafeInteger(value.line) &&
    value.line >= 1 &&
    Number.isSafeInteger(value.column) &&
    value.column >= 1;
  function metadata(document) {
    return Object.fromEntries(
      Object.keys(document)
        .filter((key) => key !== "parts")
        .map((key) => [key, document[key]]),
    );
  }
  function isContributionReference(value) {
    return (
      [1, 2].includes(value?.version) &&
      hash.test(value.partsRoot) &&
      hash.test(value.positionsRoot) &&
      Number.isSafeInteger(value.count) &&
      value.count > 0 &&
      validMetadata(value.metadata) &&
      !Object.hasOwn(value.metadata, "parts")
    );
  }
  async function persistContributions(store, document, work, { force = false, signal } = {}) {
    const state = nativeContributionTree(document);
    if (!state?.root || !state.index.root) return null;
    const binding = store.bindingIdentity ?? store.root;
    const staged = new WeakMap(),
      publications = new ContentPublicationBuffer(store, {
        signal,
        reusePublished: !force,
        onPublished(entries, receipts, bytes) {
          if ((store.bindingIdentity ?? store.root) !== binding) throw bad();
          work.documentContributionPublicationBatches =
            (work.documentContributionPublicationBatches ?? 0) + Number(entries.size > 0);
          work.documentContributionPublicationPeakBytes = Math.max(
            work.documentContributionPublicationPeakBytes ?? 0,
            bytes,
          );
          work.documentContributionPublicationPeakObjects = Math.max(
            work.documentContributionPublicationPeakObjects ?? 0,
            entries.size,
          );
          for (const { receipt, hash: address, bytes } of receipts) {
            const { node, kind, key } = receipt;
            receipt.published = true;
            const pending = staged.get(node);
            pending?.delete(key);
            if (!pending?.size) staged.delete(node);
            let addresses = written.get(node);
            if (!addresses) {
              addresses = new Map();
              written.set(node, addresses);
            }
            if (addresses.size >= 4) addresses.delete(addresses.keys().next().value);
            addresses.set(key, address);
            if (kind === "parts") nodeAddresses.set(node, address);
            if (entries.has(address)) {
              work.documentContributionNodesWritten++;
              work.documentContributionBytesWritten += bytes;
            } else work.documentContributionNodesReused++;
          }
          // Count only objects submitted to the store after batch reuse.
          work.documentContributionObjectsPublished =
            (work.documentContributionObjectsPublished ?? 0) + entries.size;
        },
      });
    const save = async (node, kind) => {
      signal?.throwIfAborted();
      const key = kind + ":" + binding;
      const known = staged.get(node)?.get(key) ?? (!force && written.get(node)?.get(key));
      if (known) {
        work.documentContributionNodesReused++;
        return known;
      }
      let value;
      if (node.left)
        value = {
          version: kind === "positions" ? 1 : 2,
          kind,
          count: node.count,
          height: node.height,
          ...(kind === "positions" ? { span: node.span } : { ordinalSpan: node.ordinalSpan }),
          left: await save(node.left, kind),
          right: await save(node.right, kind),
        };
      else if (kind === "positions")
        value = { version: 1, kind, count: 1, height: 1, span: node.span, prefix: node.prefix };
      else {
        const part = withoutPosition(node.value.value);
        value = {
          version: 2,
          kind,
          count: 1,
          height: 1,
          ordinalSpan: node.ordinalSpan,
          record: {
            value: node.value.relative ? part : node.value.value,
            ...(node.value.occurrence ? { occurrence: node.value.occurrence } : {}),
            ordinalGap: node.value.ordinalGap,
            relative: node.value.relative,
          },
        };
      }
      const receipt = { node, kind, key, published: false },
        address = await publications.append(canonical(value), receipt);
      if (!receipt.published) {
        let pending = staged.get(node);
        if (!pending) staged.set(node, (pending = new Map()));
        pending.set(key, address);
      }
      return address;
    };
    const reference = {
      version: 2,
      partsRoot: await save(state.root, "parts"),
      positionsRoot: await save(state.index.root, "positions"),
      count: state.root.count,
      metadata: metadata(document),
    };
    await publications.flush();
    signal?.throwIfAborted();
    return reference;
  }
  async function encodedNode(store, address, kind, work, signal) {
    signal?.throwIfAborted();
    if (!hash.test(address)) throw bad();
    const bytes = await store.get(address);
    signal?.throwIfAborted();
    work.documentContributionNodesRead = (work.documentContributionNodesRead ?? 0) + 1;
    work.documentContributionBytesRead = (work.documentContributionBytesRead ?? 0) + (bytes?.length ?? 0);
    if (!bytes) throw bad();
    let data;
    try {
      data = JSON.parse(bytes);
    } catch {
      throw bad();
    }
    if (
      ![1, 2].includes(data?.version) ||
      (kind === "positions" && data.version !== 1) ||
      (data.height !== undefined && (!integer(data.height) || data.height < 1 || data.height > 64)) ||
      data.kind !== kind ||
      !Number.isSafeInteger(data.count) ||
      data.count < 1
    )
      throw bad();
    if (data.left !== undefined || data.right !== undefined) {
      if (
        !hash.test(data.left) ||
        !hash.test(data.right) ||
        data.count < 2 ||
        (kind === "positions" ? !measure(data.span) : data.version === 2 && !integer(data.ordinalSpan))
      )
        throw bad();
    } else if (kind === "positions") {
      if (
        data.count !== 1 ||
        !measure(data.prefix) ||
        !measure(data.span) ||
        data.prefix.offset > data.span.offset ||
        data.prefix.lines > data.span.lines
      )
        throw bad();
    } else {
      const record = data.record;
      if (
        data.count !== 1 ||
        !record ||
        (record.occurrence !== undefined &&
          (typeof record.occurrence !== "string" || record.occurrence.length > 256)) ||
        !isSemanticPart(record.value) ||
        !(
          (record.relative === null &&
            (data.version === 1 ? record.ordinal === null : record.ordinalGap === 0)) ||
          (integer(data.version === 1 ? record.ordinal : record.ordinalGap) &&
            validPoint(record.relative?.start) &&
            validPoint(record.relative?.end) &&
            record.relative.end.offset >= record.relative.start.offset)
        ) ||
        (data.version === 2 && (!integer(data.ordinalSpan) || data.ordinalSpan !== record.ordinalGap))
      )
        throw bad();
    }
    return { data, bytes: bytes.length };
  }
  function validChildren(data, left, right, kind) {
    if (
      left.count + right.count !== data.count ||
      (kind === "positions" && !sameMeasure(join(left.span, right.span), data.span)) ||
      (kind === "parts" && data.version === 2 && data.ordinalSpan !== left.ordinalSpan + right.ordinalSpan)
    )
      throw bad();
  }
  async function readContributions(store, reference, work = {}, { signal } = {}) {
    if (!isContributionReference(reference)) throw bad();
    const decoded = new Map(),
      nodes = new Map();
    const key = (address, kind) => kind + ":" + address;
    await visitPersistentGraph(
      [
        { address: reference.positionsRoot, kind: "positions", depth: 0 },
        { address: reference.partsRoot, kind: "parts", depth: 0 },
      ],
      {
        key: ({ address, kind }) => key(address, kind),
        signal,
        read: async ({ address, kind, depth }) => {
          if (depth > 64) throw bad();
          const { data } = await encodedNode(store, address, kind, work, signal);
          decoded.set(key(address, kind), data);
          return data.left === undefined && data.right === undefined
            ? []
            : [
                { address: data.left, kind, depth: depth + 1 },
                { address: data.right, kind, depth: depth + 1 },
              ];
        },
      },
    );
    // Only this codec can turn successfully decoded nodes into native trees.
    // Completion checks every edge again: a scheduler cannot certify omissions,
    // over-deep paths or unvalidated parent/child summaries.
    const read = (address, kind, depth = 0) => {
      signal?.throwIfAborted();
      if (depth > 64) throw bad();
      const identity = key(address, kind);
      if (nodes.has(identity)) return nodes.get(identity);
      const data = decoded.get(identity);
      if (!data) throw bad();
      let node;
      if (data.left !== undefined || data.right !== undefined) {
        const left = read(data.left, kind, depth + 1),
          right = read(data.right, kind, depth + 1);
        validChildren(data, left, right, kind);
        node = immutable({
          left,
          right,
          count: data.count,
          ...(kind === "positions"
            ? { span: data.span, height: 1 + Math.max(left.height, right.height) }
            : data.version === 2
              ? { ordinalSpan: data.ordinalSpan }
              : {}),
        });
      } else if (kind === "positions") {
        node = immutable({ count: 1, height: 1, prefix: data.prefix, span: data.span });
      } else {
        const record = data.record;
        node = immutable({
          count: 1,
          value: record,
          ...(data.version === 2 ? { ordinalSpan: data.ordinalSpan } : {}),
        });
      }
      nodes.set(identity, node);
      if (kind === "parts") nodeAddresses.set(node, address);
      return node;
    };
    const positions = read(reference.positionsRoot, "positions");
    const index = Object.freeze({
      root: positions,
      at(ordinal) {
        if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= positions.count) return null;
        let node = positions,
          prefix = { offset: 0, lines: 0, column: 0 };
        while (node.left) {
          if (ordinal < node.left.count) node = node.left;
          else {
            ordinal -= node.left.count;
            prefix = join(prefix, node.left.span);
            node = node.right;
          }
        }
        return {
          block: {
            position: { start: point(join(prefix, node.prefix)), end: point(join(prefix, node.span)) },
          },
        };
      },
    });
    const encoded = read(reference.partsRoot, "parts");
    if (encoded.count !== reference.count) throw bad();
    const hydrated = new WeakMap();
    const admitted = (encoded, value) => {
      nodeAddresses.set(value, nodeAddresses.get(encoded));
      return value;
    };
    const hydrate = (node, prefix = 0) => {
      // New nodes carry relative measures and can be shared across placements.
      // Old absolute-ordinal nodes must be converted in their actual context.
      if (node.ordinalSpan !== undefined && hydrated.has(node)) return hydrated.get(node);
      if (node.left) {
        const left = hydrate(node.left, prefix),
          right = hydrate(node.right, prefix + left.ordinalSpan);
        const value = immutable({
          count: node.count,
          height: 1 + Math.max(left.height, right.height),
          ...branchSummary(left, right),
          ordinalSpan: left.ordinalSpan + right.ordinalSpan,
          authorCount: left.authorCount + right.authorCount,
          left,
          right,
        });
        hydrated.set(node, value);
        return admitted(node, value);
      }
      const record = node.value;
      if (!record.relative) {
        const value = immutable({
          count: 1,
          height: 1,
          ...leafSummary(record.value),
          ordinalSpan: 0,
          authorCount: 0,
          value: { ...record, ordinal: null, ordinalGap: 0, content: deliveryContent(record.value) },
        });
        hydrated.set(node, value);
        return admitted(node, value);
      }
      const ordinalGap = node.ordinalSpan === undefined ? record.ordinal - prefix : record.ordinalGap;
      if (!integer(ordinalGap)) throw bad();
      const ordinal = prefix + ordinalGap;
      const owner = index.at(ordinal);
      if (!owner) throw bad();
      const origin = owner.block.position.start;
      const sourcePosition = {
        start: absolutePoint(record.relative.start, origin),
        end: absolutePoint(record.relative.end, origin),
      };
      if (
        !validPoint(sourcePosition.start) ||
        !validPoint(sourcePosition.end) ||
        sourcePosition.end.offset < sourcePosition.start.offset
      )
        throw bad();
      const value = immutable({
        count: 1,
        height: 1,
        ...leafSummary(record.value),
        ordinalSpan: ordinalGap,
        authorCount: 1,
        value: {
          ...record,
          ordinal,
          ordinalGap,
          content: deliveryContent(record.value),
          value: withPosition(record.value, sourcePosition),
        },
      });
      hydrated.set(node, value);
      return admitted(node, value);
    };
    const root = hydrate(encoded);
    if (root.authorCount && root.ordinalSpan >= positions.count) throw bad();
    return restoreContributionTree(reference.metadata, root, index);
  }

  /** An asynchronous consumer can retain root references without expanding the
   * occurrence or source-position trees. Child summaries are checked only along
   * requested paths; full restoration remains an explicit separate demand. */
  async function openContributions(
    store,
    reference,
    work = {},
    { signal: openSignal, maxBytes = 16 * 2 ** 20, openWriter = () => store } = {},
  ) {
    if (!isContributionReference(reference) || reference.version !== 2 || !integer(maxBytes)) throw bad();
    const nodes = new Map();
    let resident = 0;
    const node = async (address, kind, signal) => {
      signal?.throwIfAborted();
      const key = kind + ":" + address,
        known = nodes.get(key);
      if (known) {
        nodes.delete(key);
        nodes.set(key, known);
        return known.data;
      }
      const value = await encodedNode(store, address, kind, work, signal);
      if (kind === "parts" && value.data.version !== 2) throw bad();
      const charge = value.bytes * 4;
      if (charge <= maxBytes) {
        while (nodes.size && (nodes.size >= 1024 || resident + charge > maxBytes)) {
          const first = nodes.keys().next().value;
          resident -= nodes.get(first).charge;
          nodes.delete(first);
        }
        nodes.set(key, { data: value.data, charge });
        resident += charge;
      }
      return value.data;
    };
    const children = async (data, kind, signal) => {
      const [left, right] = await Promise.all([
        node(data.left, kind, signal),
        node(data.right, kind, signal),
      ]);
      validChildren(data, left, right, kind);
      return [left, right];
    };
    const parts = await node(reference.partsRoot, "parts", openSignal),
      positions = await node(reference.positionsRoot, "positions", openSignal);
    if (parts.count !== reference.count || parts.ordinalSpan >= positions.count) throw bad();
    const positionAt = async (ordinal, signal) => {
      if (!integer(ordinal) || ordinal >= positions.count) throw bad();
      let current = positions,
        prefix = { offset: 0, lines: 0, column: 0 };
      for (let depth = 0; depth <= 64; depth++) {
        signal?.throwIfAborted();
        if (!current.left) return point(join(prefix, current.prefix));
        const [left, right] = await children(current, "positions", signal);
        if (ordinal < left.count) current = left;
        else {
          ordinal -= left.count;
          prefix = join(prefix, left.span);
          current = right;
        }
      }
      throw bad();
    };
    const positionedPart = async (record, prefix, signal) => {
      let part = record.value;
      if (record.relative) {
        const origin = await positionAt(prefix + record.ordinalGap, signal),
          sourcePosition = {
            start: absolutePoint(record.relative.start, origin),
            end: absolutePoint(record.relative.end, origin),
          };
        if (
          !validPoint(sourcePosition.start) ||
          !validPoint(sourcePosition.end) ||
          sourcePosition.end.offset < sourcePosition.start.offset
        )
          throw bad();
        part = withPosition(part, sourcePosition);
      }
      return part;
    };
    const range = async (from, to, { signal } = {}) => {
      if (!integer(from) || !integer(to) || from > to || to > parts.count) throw bad();
      const result = [];
      const visit = async (current, base = 0, prefix = 0, depth = 0) => {
        signal?.throwIfAborted();
        if (depth > 64) throw bad();
        if (base >= to || base + current.count <= from) return;
        if (current.left) {
          const [left, right] = await children(current, "parts", signal);
          await visit(left, base, prefix, depth + 1);
          await visit(right, base + left.count, prefix + left.ordinalSpan, depth + 1);
          return;
        }
        const part = await positionedPart(current.record, prefix, signal);
        result.push(immutable({ ordinal: base, part }));
      };
      await visit(parts);
      signal?.throwIfAborted();
      return result;
    };
    // Full ordered consumption retains only the current path and one part;
    // callers need not restore the native tree or collect a range array first.
    const contributions = async function* ({ signal = openSignal } = {}) {
      const visit = async function* (current, base = 0, prefix = 0, depth = 0) {
        signal?.throwIfAborted();
        if (depth > 64) throw bad();
        if (current.left) {
          const [left, right] = await children(current, "parts", signal);
          yield* visit(left, base, prefix, depth + 1);
          yield* visit(right, base + left.count, prefix + left.ordinalSpan, depth + 1);
        } else {
          const part = immutable(await positionedPart(current.record, prefix, signal));
          yield Object.freeze({
            ordinal: base,
            part,
            content: deliveryContent(part),
            occurrence: current.record.occurrence,
          });
        }
      };
      yield* visit(parts);
    };
    const replaceParagraph = async (
      { partIndex, ordinal, identity, position, delta, part },
      { signal } = {},
    ) => {
      if (
        !integer(partIndex) ||
        partIndex >= parts.count ||
        !integer(ordinal) ||
        ordinal >= positions.count ||
        typeof identity !== "string" ||
        !Number.isSafeInteger(delta) ||
        !isSemanticPart(part) ||
        part.kind !== "block" ||
        !validPoint(position?.start) ||
        !validPoint(position?.end) ||
        canonical(position) !== canonical(part.sourcePosition)
      )
        throw bad();
      const pending = new Map();
      const save = (data) => {
        const bytes = canonical(data),
          body = digest(bytes);
        pending.set(body, bytes);
        work.documentContributionNodesWritten = (work.documentContributionNodesWritten ?? 0) + 1;
        work.documentContributionBytesWritten =
          (work.documentContributionBytesWritten ?? 0) + Buffer.byteLength(bytes);
        return { body, data };
      };
      const patch = async (body, current, kind, index, prefix = 0, depth = 0) => {
        signal?.throwIfAborted();
        if (depth > 64) throw bad();
        let data;
        if (current.left) {
          const [left, right] = await children(current, kind, signal),
            goLeft = index < left.count;
          const changed = await patch(
            goLeft ? current.left : current.right,
            goLeft ? left : right,
            kind,
            goLeft ? index : index - left.count,
            goLeft ? prefix : prefix + (kind === "parts" ? left.ordinalSpan : 0),
            depth + 1,
          );
          data = {
            ...current,
            [goLeft ? "left" : "right"]: changed.body,
            ...(kind === "positions"
              ? {
                  span: join(goLeft ? changed.data.span : left.span, goLeft ? right.span : changed.data.span),
                }
              : {}),
          };
          work.documentContributionNodesReused = (work.documentContributionNodesReused ?? 0) + 1;
        } else if (kind === "positions") {
          if (
            index !== 0 ||
            current.span.lines !== current.prefix.lines ||
            current.span.offset - current.prefix.offset + delta !==
              position.end.offset - position.start.offset
          )
            throw bad();
          data = {
            ...current,
            span: {
              ...current.span,
              offset: current.span.offset + delta,
              column: current.span.column + delta,
            },
          };
        } else {
          const record = current.record;
          if (
            index !== 0 ||
            prefix + record.ordinalGap !== ordinal ||
            record.occurrence !== identity + ":0" ||
            !record.relative ||
            record.relative.start.offset !== 0 ||
            record.relative.start.line !== 1 ||
            record.relative.start.column !== 1 ||
            record.relative.end.line !== 1 ||
            record.value.kind !== "block"
          )
            throw bad();
          data = {
            ...current,
            record: {
              ...record,
              value: withoutPosition(part),
              relative: {
                start: relativePoint(position.start, position.start),
                end: relativePoint(position.end, position.start),
              },
            },
          };
        }
        return save(data);
      };
      const nextParts = await patch(reference.partsRoot, parts, "parts", partIndex),
        nextPositions = await patch(reference.positionsRoot, positions, "positions", ordinal);
      await publishContentBatch(await openWriter(signal), pending, signal);
      signal?.throwIfAborted();
      return Object.freeze({ ...reference, partsRoot: nextParts.body, positionsRoot: nextPositions.body });
    };
    const spliceParagraphs = async (token, partIndex, replacements, { signal } = {}) => {
      const plan = readProseInsertion(token);
      if (
        !plan ||
        !integer(partIndex) ||
        partIndex >= parts.count ||
        !Array.isArray(replacements) ||
        !replacements.length
      )
        throw bad();
      const [old] = await range(partIndex, partIndex + 1, { signal });
      if (old.part.kind !== "block" || canonical(old.part.sourcePosition) !== canonical(plan.row.position))
        throw bad();
      const pending = new Map(),
        save = async (data) => {
          const bytes = canonical(data),
            body = digest(bytes);
          pending.set(body, { data, bytes });
          work.documentContributionNodesWritten = (work.documentContributionNodesWritten ?? 0) + 1;
          work.documentContributionBytesWritten =
            (work.documentContributionBytesWritten ?? 0) + Buffer.byteLength(bytes);
          return { body, value: data };
        };
      const sequence = (kind) =>
        persistentMeasuredSequence({
          signal,
          unavailable: bad,
          read: async (body) => pending.get(body)?.data ?? (await node(body, kind, signal)),
          validateChildren: (parent, left, right) => validChildren(parent, left, right, kind),
          branch: (left, right) =>
            save({
              version: kind === "positions" ? 1 : 2,
              kind,
              count: left.value.count + right.value.count,
              height: 1 + Math.max(left.value.height, right.value.height),
              ...(kind === "positions"
                ? { span: join(left.value.span, right.value.span) }
                : { ordinalSpan: left.value.ordinalSpan + right.value.ordinalSpan }),
              left: left.body,
              right: right.body,
            }),
        });
      const ps = sequence("parts"),
        xs = sequence("positions"),
        [prefix, rest] = await ps.split(await ps.open(reference.partsRoot), partIndex),
        [removed, suffix] = await ps.split(rest, 1),
        newParts = [],
        newPositions = [];
      let cursor = prefix?.value.ordinalSpan ?? 0,
        index = 0;
      for (const part of replacements) {
        if (!isSemanticPart(part)) throw bad();
        if (part.kind === "literal") {
          if (part.text.trim()) throw bad();
          newParts.push(
            await save({
              version: 2,
              kind: "parts",
              height: 1,
              count: 1,
              ordinalSpan: 0,
              record: { value: part, ordinalGap: 0, relative: null },
            }),
          );
          continue;
        }
        const row = plan.rows[index],
          ordinal = plan.row.ordinal + index++;
        if (part.kind !== "block" || !row || canonical(part.sourcePosition) !== canonical(row.position))
          throw bad();
        const ordinalGap = ordinal - cursor;
        if (!integer(ordinalGap)) throw bad();
        cursor = ordinal;
        newParts.push(
          await save({
            version: 2,
            kind: "parts",
            height: 1,
            count: 1,
            ordinalSpan: ordinalGap,
            record: {
              value: withoutPosition(part),
              ordinalGap,
              occurrence: row.identity + ":0",
              relative: {
                start: relativePoint(row.position.start, row.position.start),
                end: relativePoint(row.position.end, row.position.start),
              },
            },
          }),
        );
      }
      if (
        index !== plan.rows.length ||
        cursor !== (prefix?.value.ordinalSpan ?? 0) + removed.value.ordinalSpan + plan.inserted
      )
        throw bad();
      for (const row of plan.rows) {
        const prefix = sourceMeasure(row.gap);
        newPositions.push(
          await save({
            version: 1,
            kind: "positions",
            height: 1,
            count: 1,
            prefix,
            span: join(prefix, sourceMeasure(row.text)),
          }),
        );
      }
      const [beforePositions, next] = await xs.split(
          await xs.open(reference.positionsRoot),
          plan.row.ordinal,
        ),
        [, afterPositions] = await xs.split(next, 1),
        nextParts = await ps.join(await ps.join(prefix, await ps.capture(newParts)), suffix),
        nextPositions = await xs.join(
          await xs.join(beforePositions, await xs.capture(newPositions)),
          afterPositions,
        );
      await publishContentBatch(
        await openWriter(signal),
        new Map([...pending].map(([body, { bytes }]) => [body, bytes])),
        signal,
      );
      return Object.freeze({
        ...reference,
        partsRoot: nextParts.body,
        positionsRoot: nextPositions.body,
        count: nextParts.value.count,
      });
    };
    return Object.freeze({
      metadata: immutable(reference.metadata),
      count: parts.count,
      range,
      contributions,
      replaceParagraph,
      spliceParagraphs,
      materialize: (options) => readContributions(store, reference, work, options),
    });
  }

  return Object.freeze({
    isContributionReference,
    persistContributions,
    readContributions,
    openContributions,
  });
}
