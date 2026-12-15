import { samePoint } from "../../source/bindings/source-position.mjs";
import { measuredSequence } from "../../kernel/measured-sequence-runtime.mjs";
import { syntaxPayloadKinds } from "./syntax-observation.mjs";

const empty = Object.freeze({ offset: 0, lines: 0, column: 0 });
function measure(text) {
  let lines = 0,
    column = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13 || c === 10) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      lines++;
      column = 0;
    } else column++;
  }
  return Object.freeze({ offset: text.length, lines, column });
}
const join = (a, b) => ({
  offset: a.offset + b.offset,
  lines: a.lines + b.lines,
  column: b.lines ? b.column : a.column + b.column,
});
const point = (summary) =>
  Object.freeze({
    offset: summary.offset,
    line: summary.lines + 1,
    column: summary.column + 1,
  });
function leaf(block, gap, identity) {
  const prefix = measure(gap),
    span = join(prefix, measure(block.text));
  return Object.freeze({
    block,
    gap,
    prefix,
    identity,
    span,
    count: 1,
    charge: block.stored.charge * 3 + (block.text.length + gap.length) * 2 + 1792,
    hasHtml: block.stored.hasHtml,
    kinds: syntaxPayloadKinds(block.stored.node),
  });
}
function branch(left, right) {
  return Object.freeze({
    left,
    right,
    span: join(left.span, right.span),
    count: left.count + right.count,
    charge: left.charge + right.charge,
    hasHtml: left.hasHtml || right.hasHtml,
    kinds: left.kinds && right.kinds ? Object.freeze([...new Set([...left.kinds, ...right.kinds])]) : null,
  });
}
const sequence = measuredSequence({
  leaf: ({ block, gap, identity }) => leaf(block, gap, identity),
  branch,
});
function positioned(row, prefix) {
  const start = point(join(prefix, row.prefix)),
    end = point(join(prefix, row.span));
  if (samePoint(start, row.block.position.start) && samePoint(end, row.block.position.end)) return row.block;
  return Object.freeze({ ...row.block, position: Object.freeze({ start, end }) });
}

/** A native persistent order/interval index. A proven one-unit edit copies only
 * its logarithmic path. Positions are prefix summaries, not eagerly shifted
 * records. Plain arrays remain explicit compatibility/transport boundaries. */
export class SyntaxUnitIndex {
  constructor(root) {
    this.root = root;
    Object.freeze(this);
  }
  static capture(source, blocks, identities, topology) {
    let end = 0;
    const rows = blocks.map((block, index) => {
      const row = {
        block,
        gap: source.slice(end, block.position.start.offset),
        identity: identities[index].identity,
      };
      end = block.position.end.offset;
      return row;
    });
    let root;
    if (topology) {
      if (!(topology.nodes instanceof Map)) return null;
      let ordinal = 0;
      const visited = new Set();
      const build = (address, depth = 0) => {
        if (depth > 64 || visited.has(address)) throw Error("invalid syntax topology");
        visited.add(address);
        const node = topology.nodes.get(address);
        if (!node || !Number.isSafeInteger(node.count) || node.count < 1)
          throw Error("invalid syntax topology");
        if (node.left === undefined && node.right === undefined) {
          if (node.count !== 1 || ordinal >= rows.length) throw Error("invalid syntax topology");
          return sequence.capture([rows[ordinal++]]);
        }
        const left = build(node.left, depth + 1),
          right = build(node.right, depth + 1);
        if (node.count !== left.count + right.count || Math.abs(left.height - right.height) > 1)
          throw Error("invalid syntax topology");
        return sequence.join(left, right);
      };
      try {
        root = build(topology.root);
      } catch {
        return null;
      }
      if (ordinal !== rows.length) return null;
    } else root = sequence.capture(rows);
    const index = new SyntaxUnitIndex(root);
    // CommonMark may normalize exotic author offsets (e.g. BOM/indentation).
    // Such input keeps the existing correct parser instead of guessed geometry.
    let ordinal = 0;
    for (const row of index.entries()) {
      if (
        !samePoint(row.block.position.start, blocks[ordinal].position.start) ||
        !samePoint(row.block.position.end, blocks[ordinal].position.end)
      )
        return null;
      ordinal++;
    }
    return index;
  }
  get count() {
    return this.root?.count ?? 0;
  }
  get charge() {
    return this.root?.charge ?? 0;
  }
  get hasHtml() {
    return this.root?.hasHtml ?? false;
  }
  at(ordinal, onVisit) {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= this.count) return null;
    let node = this.root,
      prefix = empty;
    while (node.left) {
      onVisit?.();
      if (ordinal < node.left.count) node = node.left;
      else {
        ordinal -= node.left.count;
        prefix = join(prefix, node.left.span);
        node = node.right;
      }
    }
    onVisit?.();
    return { block: positioned(node, prefix), identity: node.identity, gap: node.gap };
  }
  containing(offset, onVisit) {
    if (!this.root || !Number.isSafeInteger(offset) || offset < 0 || offset > this.root.span.offset)
      return null;
    let node = this.root,
      prefix = empty,
      ordinal = 0;
    while (node.left) {
      onVisit?.();
      const leftEnd = prefix.offset + node.left.span.offset;
      if (offset <= leftEnd) node = node.left;
      else {
        prefix = join(prefix, node.left.span);
        ordinal += node.left.count;
        node = node.right;
      }
    }
    onVisit?.();
    return { ordinal, block: positioned(node, prefix), identity: node.identity };
  }
  replace(ordinal, block, onVisit) {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= this.count)
      throw Error("invalid indexed syntax replacement");
    const row = this.at(ordinal);
    return new SyntaxUnitIndex(sequence.replace(this.root, ordinal, { ...row, block }, onVisit));
  }
  splice(ordinal, remove, rows, onWrite) {
    return new SyntaxUnitIndex(sequence.splice(this.root, ordinal, remove, rows, onWrite));
  }
  *matching(types, from = 0, to = this.count) {
    if (
      !Array.isArray(types) ||
      !types.every((type) => typeof type === "string") ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 0 ||
      from > to ||
      to > this.count
    )
      throw Error("invalid syntax fact selection");
    const walk = function* (node, prefix, ordinal) {
      if (
        !node ||
        ordinal >= to ||
        ordinal + node.count <= from ||
        (node.kinds && !types.some((type) => node.kinds.includes(type)))
      )
        return;
      if (!node.left) {
        yield { ordinal, block: positioned(node, prefix), identity: node.identity, gap: node.gap };
        return;
      }
      yield* walk(node.left, prefix, ordinal);
      yield* walk(node.right, join(prefix, node.left.span), ordinal + node.left.count);
    };
    yield* walk(this.root, empty, 0);
  }
  *entries(from = 0, to = this.count) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > this.count)
      throw Error("invalid syntax interval");
    const walk = function* (node, prefix, ordinal) {
      if (!node || ordinal >= to || ordinal + node.count <= from) return;
      if (!node.left) {
        yield { block: positioned(node, prefix), identity: node.identity, gap: node.gap };
        return;
      }
      yield* walk(node.left, prefix, ordinal);
      yield* walk(node.right, join(prefix, node.left.span), ordinal + node.left.count);
    };
    yield* walk(this.root, empty, 0);
  }
}
