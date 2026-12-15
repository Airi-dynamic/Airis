import { serialize, deserialize } from "node:v8";
import { createHash } from "node:crypto";
import { canonical, digest } from "../../storage/content-identity.mjs";
import {
  MARKDOWN_SYNTAX,
  syntaxSnapshotData,
  restoreStoredMarkdownSyntax,
  nativeSyntaxIndex,
  parseMarkdownSyntax,
  isLocallyEditablePlainParagraph,
  MarkdownSyntaxSession,
} from "./markdown-syntax.mjs";
import { storageTreeParallelism, storageTreeChildren } from "../../storage/storage-tree-work.mjs";
import { persistentMeasuredSequence } from "../../storage/trees/persistent-measured-sequence.mjs";
import { readProseInsertion, sourceMeasure } from "./prose-range.mjs";
import { pointAfterReplacement } from "../../source/bindings/source-position.mjs";

const hash = /^[a-f0-9]{64}$/u,
  stored = new WeakMap();
const invalid = () =>
  Object.assign(Error("invalid stored Markdown syntax directory"), { code: "MARKDOWN_SYNTAX_INVALID" });
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const measure = (value) => value && [value.offset, value.lines, value.column].every(integer);
const empty = Object.freeze({ offset: 0, lines: 0, column: 0 });
const join = (a, b) => ({
  offset: a.offset + b.offset,
  lines: a.lines + b.lines,
  column: b.lines ? b.column : a.column + b.column,
});
const point = (value) => ({ offset: value.offset, line: value.lines + 1, column: value.column + 1 });
const same = (a, b) => a.offset === b.offset && a.lines === b.lines && a.column === b.column;
export const syntaxStoreWork = () => ({
  syntaxDirectoryNodesRead: 0,
  syntaxDirectoryBytesRead: 0,
  syntaxDirectoryNodesWritten: 0,
  syntaxDirectoryNodesReused: 0,
  syntaxDirectoryBytesWritten: 0,
  syntaxDirectoryNodesBound: 0,
  syntaxPayloadsRead: 0,
  syntaxPayloadBytesRead: 0,
  syntaxLexemesRead: 0,
  syntaxLexemeBytesRead: 0,
});

/** The existing native parser order is the persistent directory. Source
 * lexemes and AST payloads are separate consumers; neither a range lookup nor
 * a source comparison needs to decode the other representation. */
export async function persistStoredSyntax(
  store,
  snapshot,
  implementation,
  { sourceDigest, signal, force = false, work = syntaxStoreWork() } = {},
) {
  const data = syntaxSnapshotData(snapshot);
  if (!data) return null;
  if (!hash.test(implementation) || !hash.test(sourceDigest) || !snapshot.source.isWellFormed())
    throw invalid();
  const put = async (bytes) => {
    work.syntaxDirectoryBytesWritten += Buffer.byteLength(bytes);
    return store.put(bytes);
  };
  const save = async (node, parallelism) => {
    signal?.throwIfAborted();
    let stores = stored.get(node);
    const prior = stores?.get(store.bindingIdentity ?? store.root);
    if (prior && !force) {
      work.syntaxDirectoryNodesReused++;
      return prior;
    }
    const value = {
      version: 1,
      count: node.count,
      height: node.height,
      charge: node.charge,
      span: node.span,
      kinds: node.kinds,
      hasHtml: node.hasHtml,
    };
    if (node.left) {
      const [left, right] = await storageTreeChildren(
        parallelism,
        (budget) => save(node.left, budget),
        (budget) => save(node.right, budget),
      );
      Object.assign(value, { kind: "branch", left, right });
    } else
      Object.assign(value, {
        kind: "unit",
        prefix: node.prefix,
        identity: node.identity,
        syntaxKind: node.block.kind,
        payload: await put(serialize(node.block.stored.node)),
        lexemes: await put(serialize({ gap: node.gap, text: node.block.text })),
      });
    const address = await put(canonical(value));
    work.syntaxDirectoryNodesWritten++;
    signal?.throwIfAborted();
    const remember = () => {
      let bindings = stored.get(node);
      if (!bindings) {
        bindings = new Map();
        stored.set(node, bindings);
      }
      if (bindings.size >= 4) bindings.delete(bindings.keys().next().value);
      bindings.set(store.bindingIdentity ?? store.root, address);
    };
    // File CAS puts are durable before returning. Transactional containers must
    // not let rolled-back objects become in-process persistence witnesses.
    if (store.afterCommit) store.afterCommit(remember);
    else remember();
    return address;
  };
  const root = await save(data.index.root, storageTreeParallelism(store));
  const { index: _index, ...syntax } = data;
  const header = {
    version: 1,
    kind: "markdown-syntax-directory",
    grammar: MARKDOWN_SYNTAX,
    engine: process.versions.v8,
    implementation,
    document: snapshot.document,
    sourceDigest,
    sourceUnits: snapshot.source.length,
    tail: snapshot.source.slice(data.index.root.span.offset),
    count: data.index.count,
    root,
    syntax,
  };
  signal?.throwIfAborted();
  return Object.freeze({ body: await put(canonical(header)), sourceDigest, implementation });
}

export async function openStoredSyntax(
  store,
  reference,
  { document, implementation, sourceDigest, signal, work = syntaxStoreWork() } = {},
) {
  if (
    !hash.test(reference?.body) ||
    reference.implementation !== implementation ||
    (sourceDigest !== undefined && reference.sourceDigest !== sourceDigest)
  )
    throw invalid();
  const bytes = await store.get(reference.body);
  signal?.throwIfAborted();
  work.syntaxDirectoryNodesRead++;
  work.syntaxDirectoryBytesRead += bytes?.length ?? 0;
  if (!bytes) throw invalid();
  let header;
  try {
    header = JSON.parse(bytes);
  } catch {
    throw invalid();
  }
  if (
    header.version !== 1 ||
    header.kind !== "markdown-syntax-directory" ||
    header.grammar !== MARKDOWN_SYNTAX ||
    header.engine !== process.versions.v8 ||
    header.document !== document ||
    header.implementation !== implementation ||
    header.sourceDigest !== reference.sourceDigest ||
    !hash.test(header.sourceDigest) ||
    !hash.test(header.root) ||
    !integer(header.sourceUnits) ||
    !integer(header.count) ||
    !header.count ||
    typeof header.tail !== "string" ||
    !integer(header.syntax?.charge)
  )
    throw invalid();
  const nodes = new Map(),
    pendingNodes = new Map(),
    known = new Set(),
    readRows = new WeakMap();
  const readMany = async (addresses) => {
    if (store.getMany) return store.getMany(addresses);
    const values = new Map();
    for (const address of addresses) values.set(address, await store.get(address));
    return values;
  };
  const node = async (address, trace) => {
    signal?.throwIfAborted();
    const prior = trace?.get(address) ?? nodes.get(address);
    if (prior) {
      trace?.set(address, prior);
      return prior;
    }
    let pending = pendingNodes.get(address);
    if (!pending) {
      pending = readNode(address);
      pendingNodes.set(address, pending);
    }
    try {
      const value = await pending;
      trace?.set(address, value);
      return value;
    } finally {
      if (pendingNodes.get(address) === pending) pendingNodes.delete(address);
    }
  };
  const readNode = async (address) => acceptNode(address, await store.get(address));
  const acceptNode = (address, bytes, trace) => {
    signal?.throwIfAborted();
    work.syntaxDirectoryNodesRead++;
    work.syntaxDirectoryBytesRead += bytes?.length ?? 0;
    if (!bytes) throw invalid();
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw invalid();
    }
    if (
      value.version !== 1 ||
      !integer(value.count) ||
      !value.count ||
      !measure(value.span) ||
      (value.height !== undefined && (!integer(value.height) || value.height < 1 || value.height > 64)) ||
      (value.charge !== undefined && !integer(value.charge)) ||
      typeof value.hasHtml !== "boolean" ||
      (value.kinds !== null &&
        (!Array.isArray(value.kinds) || value.kinds.some((kind) => typeof kind !== "string")))
    )
      throw invalid();
    if (value.kind === "branch") {
      if (value.count < 2 || !hash.test(value.left) || !hash.test(value.right)) throw invalid();
    } else if (
      value.kind !== "unit" ||
      value.count !== 1 ||
      !measure(value.prefix) ||
      value.prefix.offset > value.span.offset ||
      typeof value.identity !== "string" ||
      typeof value.syntaxKind !== "string" ||
      !hash.test(value.payload) ||
      !hash.test(value.lexemes)
    )
      throw invalid();
    if (nodes.size >= 1024) nodes.delete(nodes.keys().next().value);
    nodes.set(address, value);
    known.add(address);
    trace?.set(address, value);
    return value;
  };
  const root = await node(header.root);
  if (root.count !== header.count || root.span.offset + header.tail.length !== header.sourceUnits)
    throw invalid();
  const decodeLexemes = (value, bytes) => {
    signal?.throwIfAborted();
    work.syntaxLexemesRead++;
    work.syntaxLexemeBytesRead += bytes?.length ?? 0;
    if (!bytes) throw invalid();
    let decoded;
    try {
      decoded = deserialize(bytes);
    } catch {
      throw invalid();
    }
    if (
      typeof decoded?.gap !== "string" ||
      typeof decoded.text !== "string" ||
      decoded.gap.length !== value.prefix.offset ||
      decoded.gap.length + decoded.text.length !== value.span.offset
    )
      throw invalid();
    return decoded;
  };
  const lexemes = async (value) => decodeLexemes(value, await store.get(value.lexemes));
  const payload = async (value) => {
    const bytes = await store.get(value.payload);
    signal?.throwIfAborted();
    work.syntaxPayloadsRead++;
    work.syntaxPayloadBytesRead += bytes?.length ?? 0;
    if (!bytes) throw invalid();
    let parsed;
    try {
      parsed = deserialize(bytes);
    } catch {
      throw invalid();
    }
    if (parsed?.type !== value.syntaxKind) throw invalid();
    return parsed;
  };
  const parallelism = storageTreeParallelism(store);
  // A fixed budget follows the selected subtrees. Ordered concatenation keeps
  // occurrence positions stable while independent authenticated reads overlap.
  const selected = async (
    address,
    from,
    to,
    read,
    ordinal = 0,
    base = empty,
    depth = 0,
    trace,
    budget = parallelism,
  ) => {
    if (depth > 64) throw invalid();
    const value = await node(address, trace);
    if (ordinal >= to || ordinal + value.count <= from) return [];
    if (value.kind === "unit") return [await read({ address, value, ordinal, base })];
    const [left, right] = await storageTreeChildren(
      budget,
      () => node(value.left, trace),
      () => node(value.right, trace),
    );
    if (value.count !== left.count + right.count || !same(value.span, join(left.span, right.span)))
      throw invalid();
    const children = await storageTreeChildren(
      budget,
      (next) => selected(value.left, from, to, read, ordinal, base, depth + 1, trace, next),
      (next) =>
        selected(
          value.right,
          from,
          to,
          read,
          ordinal + left.count,
          join(base, left.span),
          depth + 1,
          trace,
          next,
        ),
    );
    return children[0].concat(children[1]);
  };
  const selection = (from, to, read, trace) => {
    if (!integer(from) || !integer(to) || from > to || to > header.count) throw invalid();
    return selected(header.root, from, to, read, 0, empty, 0, trace);
  };
  const readRow = async ({ address, value, ordinal, base }) => {
    const raw = await lexemes(value),
      parsed = await payload(value);
    const row = {
      ordinal,
      identity: value.identity,
      kind: value.syntaxKind,
      node: parsed,
      ...raw,
      position: { start: point(join(base, value.prefix)), end: point(join(base, value.span)) },
    };
    readRows.set(row, { address, value });
    return row;
  };
  const range = (from, to, trace) => selection(from, to, readRow, trace);
  const decodeRow = ({ address, value, ordinal, base }, raw, bytes) => {
    signal?.throwIfAborted();
    work.syntaxPayloadsRead++;
    work.syntaxPayloadBytesRead += bytes?.length ?? 0;
    if (!bytes) throw invalid();
    let parsed;
    try {
      parsed = deserialize(bytes);
    } catch {
      throw invalid();
    }
    if (parsed?.type !== value.syntaxKind) throw invalid();
    const row = {
      ordinal,
      identity: value.identity,
      kind: value.syntaxKind,
      node: parsed,
      ...raw,
      position: { start: point(join(base, value.prefix)), end: point(join(base, value.span)) },
    };
    readRows.set(row, { address, value });
    return row;
  };
  let topologyPromise;
  const topology = () =>
    (topologyPromise ??= (async () => {
      const result = new Map([[header.root, root]]);
      let frontier = root.kind === "branch" ? [root.left, root.right] : [];
      while (frontier.length) {
        const next = [];
        for (let at = 0; at < frontier.length; at += 64) {
          const addresses = [...new Set(frontier.slice(at, at + 64))].filter(
            (address) => !result.has(address),
          );
          const bytes = await readMany(addresses);
          for (const address of addresses) {
            const value = acceptNode(address, bytes.get(address), result);
            if (value.kind === "branch") next.push(value.left, value.right);
          }
        }
        frontier = next;
      }
      return result;
    })());
  return Object.freeze({
    header: Object.freeze(header),
    work,
    count: header.count,
    range: (from, to) => range(from, to),
    async spliceParagraphs(token, { sourceDigest: nextDigest } = {}) {
      const plan = readProseInsertion(token, { root: header.root });
      if (
        !plan ||
        !hash.test(nextDigest) ||
        digest(plan.before) !== header.sourceDigest ||
        digest(plan.source) !== nextDigest ||
        !integer(root.charge)
      )
        throw invalid();
      const pending = new Map(),
        save = async (value) => {
          const bytes = canonical(value),
            body = await store.put(bytes);
          pending.set(body, value);
          work.syntaxDirectoryNodesWritten++;
          work.syntaxDirectoryBytesWritten += Buffer.byteLength(bytes);
          return { body, value };
        };
      const sequence = persistentMeasuredSequence({
        signal,
        unavailable: invalid,
        read: async (body) => pending.get(body) ?? (await node(body)),
        validateChildren: (parent, left, right) => {
          if (
            !same(parent.span, join(left.span, right.span)) ||
            !integer(left.charge) ||
            !integer(right.charge) ||
            parent.charge !== left.charge + right.charge ||
            parent.hasHtml !== (left.hasHtml || right.hasHtml)
          )
            throw invalid();
        },
        branch: async (left, right) => {
          const a = left.value,
            b = right.value;
          if (!integer(a.charge) || !integer(b.charge)) throw invalid();
          return save({
            version: 1,
            kind: "branch",
            count: a.count + b.count,
            height: 1 + Math.max(a.height, b.height),
            charge: a.charge + b.charge,
            span: join(a.span, b.span),
            hasHtml: a.hasHtml || b.hasHtml,
            kinds: a.kinds && b.kinds ? [...new Set([...a.kinds, ...b.kinds])] : null,
            left: left.body,
            right: right.body,
          });
        },
      });
      const local = new MarkdownSyntaxSession(document).parse(
          plan.source.slice(plan.row.position.start.offset, plan.row.position.end.offset + plan.delta),
        ),
        index = nativeSyntaxIndex(local.snapshot),
        leaves = [];
      if (index.count !== plan.rows.length) throw invalid();
      for (const [ordinal, row] of plan.rows.entries()) {
        const native = index.at(ordinal),
          block = native.block;
        if (block.text !== row.text || block.kind !== "paragraph") throw invalid();
        const raw = serialize({ gap: row.gap, text: row.text }),
          payloadBytes = serialize(block.stored.node);
        const payloadBody = await store.put(payloadBytes),
          lexemeBody = await store.put(raw);
        work.syntaxDirectoryBytesWritten += payloadBytes.length + raw.length;
        const prefix = sourceMeasure(row.gap),
          span = join(prefix, sourceMeasure(row.text));
        leaves.push(
          await save({
            version: 1,
            kind: "unit",
            count: 1,
            height: 1,
            charge: block.stored.charge * 3 + (row.text.length + row.gap.length) * 2 + 1792,
            span,
            prefix,
            kinds: ["paragraph", "text"],
            hasHtml: false,
            identity: row.identity,
            syntaxKind: "paragraph",
            payload: payloadBody,
            lexemes: lexemeBody,
          }),
        );
      }
      const [before, rest] = await sequence.split(await sequence.open(header.root), plan.row.ordinal),
        [, after] = await sequence.split(rest, 1),
        middle = await sequence.capture(leaves),
        nextRoot = await sequence.join(await sequence.join(before, middle), after);
      if (nextRoot.value.span.offset + header.tail.length !== plan.source.length) throw invalid();
      const next = {
        ...header,
        root: nextRoot.body,
        count: nextRoot.value.count,
        sourceDigest: nextDigest,
        sourceUnits: plan.source.length,
        syntax: {
          ...header.syntax,
          charge: 512 + plan.source.length * 2 + nextRoot.value.charge,
          identityMeta: { ...header.syntax.identityMeta, nextId: plan.nextId },
          position: {
            ...header.syntax.position,
            end: pointAfterReplacement(
              header.syntax.position.end,
              plan.row.position.end,
              plan.rows.at(-1).position.end,
            ),
          },
        },
      };
      const result = await save(next);
      return Object.freeze({ body: result.body, sourceDigest: nextDigest, implementation });
    },
    /** Author placement alone has no payload/native authority. It lets a cold
     * consumer check the complete unit-plan correspondence without restoring ASTs. */
    async metadata() {
      const trace = await topology();
      return selection(
        0,
        header.count,
        ({ value, ordinal, base }) => ({
          ordinal,
          identity: value.identity,
          kind: value.syntaxKind,
          position: { start: point(join(base, value.prefix)), end: point(join(base, value.span)) },
        }),
        trace,
      );
    },
    async matching(types) {
      if (!Array.isArray(types) || types.some((type) => typeof type !== "string")) throw invalid();
      const visit = async (address, ordinal = 0, base = empty, depth = 0) => {
        if (depth > 64) throw invalid();
        const value = await node(address);
        if (value.kinds && !types.some((type) => value.kinds.includes(type))) return [];
        if (value.kind === "unit") return [await readRow({ address, value, ordinal, base })];
        const [left, right] = await storageTreeChildren(
          parallelism,
          () => node(value.left),
          () => node(value.right),
        );
        if (value.count !== left.count + right.count || !same(value.span, join(left.span, right.span)))
          throw invalid();
        const rows = await storageTreeChildren(
          parallelism,
          () => visit(value.left, ordinal, base, depth + 1),
          () => visit(value.right, ordinal + left.count, join(base, left.span), depth + 1),
        );
        return rows[0].concat(rows[1]);
      };
      return visit(header.root);
    },
    /** Placement demand reads directory summaries only. It grants no payload,
     * AST or restored native parser authority. Equal boundary offsets keep the
     * same containing rule as containing(), including a preceding unit end. */
    async metadataAtOffsets(requested) {
      if (
        !Array.isArray(requested) ||
        requested.some((offset) => !integer(offset) || offset > root.span.offset)
      )
        throw invalid();
      const wanted = [...new Set(requested)].sort((a, b) => a - b),
        rows = new Map();
      if (!wanted.length) return rows;
      let frontier = [{ value: root, ordinal: 0, base: empty, from: 0, to: wanted.length, depth: 0 }];
      while (frontier.length) {
        const branches = [];
        for (const current of frontier) {
          signal?.throwIfAborted();
          if (current.depth > 64) throw invalid();
          const { value, ordinal, base, from, to } = current;
          if (value.kind === "branch") {
            branches.push(current);
            continue;
          }
          const row = {
            ordinal,
            identity: value.identity,
            kind: value.syntaxKind,
            position: { start: point(join(base, value.prefix)), end: point(join(base, value.span)) },
          };
          for (let at = from; at < to; at++) rows.set(wanted[at], row);
        }
        const addresses = [...new Set(branches.flatMap(({ value }) => [value.left, value.right]))],
          children = new Map();
        for (let at = 0; at < addresses.length; at += 128) {
          const batch = addresses.slice(at, at + 128),
            missing = [];
          for (const address of batch) {
            const known = nodes.get(address);
            if (known) children.set(address, known);
            else missing.push(address);
          }
          const bytes = await readMany(missing);
          for (const address of missing) children.set(address, acceptNode(address, bytes.get(address)));
        }
        frontier = [];
        for (const { value, ordinal, base, from, to, depth } of branches) {
          const left = children.get(value.left),
            right = children.get(value.right);
          if (value.count !== left.count + right.count || !same(value.span, join(left.span, right.span)))
            throw invalid();
          const boundary = base.offset + left.span.offset;
          let lo = from,
            hi = to;
          while (lo < hi) {
            const middle = (lo + hi) >>> 1;
            if (wanted[middle] <= boundary) lo = middle + 1;
            else hi = middle;
          }
          if (from < lo) frontier.push({ value: left, ordinal, base, from, to: lo, depth: depth + 1 });
          if (lo < to)
            frontier.push({
              value: right,
              ordinal: ordinal + left.count,
              base: join(base, left.span),
              from: lo,
              to,
              depth: depth + 1,
            });
        }
      }
      signal?.throwIfAborted();
      return rows;
    },
    /** Replace one authenticated closed plain paragraph, preserving the existing
     * directory/occurrence encoding. Unchanged leaves never acquire new proof. */
    async replaceParagraph(row, before, source, { sourceDigest: nextDigest } = {}) {
      const proof = readRows.get(row),
        delta = source.length - header.sourceUnits;
      if (
        !proof ||
        row.kind !== "paragraph" ||
        row.position.start.column !== 1 ||
        !hash.test(nextDigest) ||
        digest(source) !== nextDigest ||
        digest(before) !== header.sourceDigest ||
        before.slice(0, row.position.start.offset) !== source.slice(0, row.position.start.offset) ||
        before.slice(row.position.end.offset) !== source.slice(row.position.end.offset + delta) ||
        before.slice(row.position.start.offset, row.position.end.offset) !== row.text
      )
        throw invalid();
      const text = source.slice(row.position.start.offset, row.position.end.offset + delta);
      if (!isLocallyEditablePlainParagraph(row.text) || !isLocallyEditablePlainParagraph(text))
        throw invalid();
      const parsed = parseMarkdownSyntax(text),
        replacement = parsed.children[0];
      if (
        parsed.children.length !== 1 ||
        replacement.type !== "paragraph" ||
        replacement.children.length !== 1 ||
        replacement.children[0].type !== "text" ||
        replacement.children[0].value !== text
      )
        throw invalid();
      const put = async (value) => {
        const bytes = typeof value === "string" ? value : canonical(value);
        work.syntaxDirectoryBytesWritten += Buffer.byteLength(bytes);
        return store.put(bytes);
      };
      const payload = serialize(replacement),
        lexemes = serialize({ gap: row.gap, text });
      work.syntaxDirectoryBytesWritten += payload.length + lexemes.length;
      const leaf = {
        ...proof.value,
        payload: await store.put(payload),
        lexemes: await store.put(lexemes),
        ...(proof.value.charge !== undefined ? { charge: proof.value.charge + 8 * delta } : {}),
        span: {
          ...proof.value.span,
          offset: proof.value.span.offset + delta,
          column: proof.value.span.column + delta,
        },
      };
      const walk = async (address, index, depth = 0) => {
        if (depth > 64) throw invalid();
        const value = await node(address);
        let next;
        if (value.kind === "unit") {
          if (index !== 0 || address !== proof.address) throw invalid();
          next = leaf;
        } else {
          const left = await node(value.left),
            right = await node(value.right);
          if (value.count !== left.count + right.count || !same(value.span, join(left.span, right.span)))
            throw invalid();
          const goLeft = index < left.count,
            child = await walk(
              goLeft ? value.left : value.right,
              goLeft ? index : index - left.count,
              depth + 1,
            );
          next = {
            ...value,
            [goLeft ? "left" : "right"]: child.body,
            ...(value.charge !== undefined ? { charge: value.charge + 8 * delta } : {}),
            span: join(goLeft ? child.value.span : left.span, goLeft ? right.span : child.value.span),
          };
          work.syntaxDirectoryNodesReused++;
        }
        work.syntaxDirectoryNodesWritten++;
        return { body: await put(next), value: next };
      };
      const nextRoot = await walk(header.root, row.ordinal),
        end = header.syntax.position.end;
      const next = {
        ...header,
        sourceDigest: nextDigest,
        sourceUnits: source.length,
        root: nextRoot.body,
        syntax: {
          ...header.syntax,
          charge: header.syntax.charge + 10 * delta,
          position: {
            ...header.syntax.position,
            end: {
              ...end,
              offset: end.offset + delta,
              ...(end.line === row.position.end.line ? { column: end.column + delta } : {}),
            },
          },
        },
      };
      if (!integer(next.syntax.charge) || nextRoot.value.span.offset + next.tail.length !== source.length)
        throw invalid();
      return Object.freeze({ body: await put(next), sourceDigest: nextDigest, implementation });
    },
    /** Authenticate only the measured path and selected unit. The caller still
     * proves its exact source bytes; this is not a complete restored snapshot. */
    async containing(offset) {
      if (!integer(offset) || offset > root.span.offset) return null;
      let address = header.root,
        value = root,
        ordinal = 0,
        base = empty,
        depth = 0;
      while (value.kind === "branch") {
        if (++depth > 64) throw invalid();
        const [left, right] = await storageTreeChildren(
          parallelism,
          () => node(value.left),
          () => node(value.right),
        );
        if (value.count !== left.count + right.count || !same(value.span, join(left.span, right.span)))
          throw invalid();
        if (offset <= base.offset + left.span.offset) {
          address = value.left;
          value = left;
        } else {
          address = value.right;
          ordinal += left.count;
          base = join(base, left.span);
          value = right;
        }
      }
      return readRow({ address, value, ordinal, base });
    },
    /** Retention authenticates the stored closure without creating a second
     * native AST/snapshot. It grants no restored parser identity or edit proof. */
    async verifyObjects() {
      const checksum = createHash("sha256"),
        ids = new Set(),
        meta = header.syntax.identityMeta;
      if (
        header.syntax.root?.type !== "root" ||
        meta?.version !== 1 ||
        meta.document !== document ||
        !integer(meta.nextId) ||
        header.syntax.position?.end?.offset !== header.sourceUnits
      )
        throw invalid();
      let units = 0,
        pending = "";
      const append = (text) => {
        text = pending + text;
        pending = "";
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
          pending = text.slice(-1);
          text = text.slice(0, -1);
        }
        if (!text.isWellFormed()) throw invalid();
        checksum.update(text);
      };
      const walk = async (address, depth = 0) => {
        if (depth > 64) throw invalid();
        const value = await node(address);
        if (value.kind === "branch") {
          const left = await node(value.left),
            right = await node(value.right);
          if (value.count !== left.count + right.count || !same(value.span, join(left.span, right.span)))
            throw invalid();
          await walk(value.left, depth + 1);
          await walk(value.right, depth + 1);
          return;
        }
        const raw = await lexemes(value),
          parsed = await payload(value);
        const serial = /^b[0-9a-z]+$/u.test(value.identity) ? parseInt(value.identity.slice(1), 36) : NaN;
        if (
          !integer(serial) ||
          serial >= meta.nextId ||
          ids.has(value.identity) ||
          !parsed.position?.start ||
          !parsed.position?.end ||
          parsed.position.end.offset - parsed.position.start.offset !== raw.text.length
        )
          throw invalid();
        ids.add(value.identity);
        units++;
        append(raw.gap);
        append(raw.text);
      };
      await walk(header.root);
      append(header.tail);
      signal?.throwIfAborted();
      if (pending || units !== header.count || checksum.digest("hex") !== header.sourceDigest)
        throw invalid();
      return header.root;
    },
    async source() {
      const chunks = await selection(0, header.count, async ({ value }) => {
        const raw = await lexemes(value);
        return raw.gap + raw.text;
      });
      chunks.push(header.tail);
      const source = chunks.join("");
      if (!source.isWellFormed() || digest(source) !== header.sourceDigest) throw invalid();
      return source;
    },
    async complete() {
      // complete() explicitly consumes the whole directory. Batch only reached
      // metadata and leaf bodies; range() retains its ordinary on-demand reads.
      const directoryNodes = await topology();
      const rows = [],
        batch = [];
      const flush = async () => {
        const addresses = batch.flatMap(({ value }) => [value.lexemes, value.payload]),
          bytes = await readMany(addresses);
        for (const entry of batch)
          rows.push(
            decodeRow(
              entry,
              decodeLexemes(entry.value, bytes.get(entry.value.lexemes)),
              bytes.get(entry.value.payload),
            ),
          );
        batch.length = 0;
      };
      for (const entry of await selection(0, header.count, (entry) => entry, directoryNodes)) {
        batch.push(entry);
        if (batch.length === 64) await flush();
      }
      if (batch.length) await flush();
      const source = rows.flatMap((row) => [row.gap, row.text]).join("") + header.tail;
      if (digest(source) !== header.sourceDigest) throw invalid();
      let result;
      try {
        result = restoreStoredMarkdownSyntax(document, source, header.syntax, rows, {
          root: header.root,
          nodes: directoryNodes,
        });
      } catch {
        throw invalid();
      }
      // Recovered leaves keep their authenticated CAS products. Rebalancing may
      // create a new branch shape; bind only metadata addresses actually read in
      // this directory, never a guessed digest whose object may not exist.
      let ordinal = 0;
      const bind = (node) => {
        const value = {
          version: 1,
          count: node.count,
          height: node.height,
          charge: node.charge,
          span: node.span,
          kinds: node.kinds,
          hasHtml: node.hasHtml,
        };
        if (node.left) {
          const left = bind(node.left),
            right = bind(node.right);
          if (!left || !right) return null;
          Object.assign(value, { kind: "branch", left, right });
        } else {
          const proof = readRows.get(rows[ordinal++]);
          Object.assign(value, {
            kind: "unit",
            prefix: node.prefix,
            identity: node.identity,
            syntaxKind: node.block.kind,
            payload: proof.value.payload,
            lexemes: proof.value.lexemes,
          });
        }
        const address = digest(canonical(value));
        if (!known.has(address)) return null;
        let stores = stored.get(node);
        if (!stores) {
          stores = new Map();
          stored.set(node, stores);
        }
        if (stores.size >= 4) stores.delete(stores.keys().next().value);
        stores.set(store.bindingIdentity ?? store.root, address);
        work.syntaxDirectoryNodesBound++;
        return address;
      };
      bind(nativeSyntaxIndex(result.snapshot).root);
      return result;
    },
  });
}
