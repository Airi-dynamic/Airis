import { measuredSequence } from "../../kernel/measured-sequence-runtime.mjs";
const sequence = measuredSequence({
  leaf: (value) => ({ value, span: value.gap, min: value.origin, max: value.origin }),
  branch: (left, right) => ({ span: left.span + right.span, min: left.min, max: right.max }),
});
/** Sparse immutable placement of source-bearing syntax units. Ordinary edits
 * adjust one following gap; source changes must obtain a new proof instead. */
export class SourceOwnerIndex {
  constructor(root) {
    this.root = root;
    Object.freeze(this);
  }
  static capture(ordinals) {
    const values = [...new Set(ordinals)].sort((a, b) => a - b);
    let previous = 0;
    return new SourceOwnerIndex(
      sequence.capture(
        values.map((origin) => {
          if (!Number.isSafeInteger(origin) || origin < 0) throw Error("invalid source owner ordinal");
          const value = Object.freeze({ origin, gap: origin - previous });
          previous = origin;
          return value;
        }),
      ),
    );
  }
  forward(origin) {
    let node = this.root,
      prefix = 0;
    if (!Number.isSafeInteger(origin) || !node || origin < node.min || origin > node.max) return null;
    while (node.left) {
      if (origin <= node.left.max) node = node.left;
      else {
        prefix += node.left.span;
        node = node.right;
      }
    }
    return node.value.origin === origin ? prefix + node.span : null;
  }
  #following(ordinal) {
    let node = this.root,
      prefix = 0,
      rank = 0;
    if (!node || ordinal > node.span) return null;
    while (node.left) {
      if (ordinal <= prefix + node.left.span) node = node.left;
      else {
        prefix += node.left.span;
        rank += node.left.count;
        node = node.right;
      }
    }
    return { node, rank, ordinal: prefix + node.span };
  }
  reverse(ordinal) {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null;
    const row = this.#following(ordinal);
    return row?.ordinal === ordinal ? row.node.value.origin : null;
  }
  apply({ from, removed, inserted }, onWork) {
    if (![from, removed, inserted].every((value) => Number.isSafeInteger(value) && value >= 0))
      throw Error("invalid source owner edit");
    const row = this.#following(from),
      end = from + removed;
    if (!Number.isSafeInteger(end)) throw Error("invalid source owner edit extent");
    if (row && row.ordinal < end) return null;
    const shift = inserted - removed;
    if (!row || !shift) return this;
    const gap = row.node.value.gap + shift;
    if (!Number.isSafeInteger(gap) || gap < 0) throw Error("source owner edit overlaps an unchanged binding");
    let written = 0;
    const root = sequence.replace(
      this.root,
      row.rank,
      Object.freeze({ ...row.node.value, gap }),
      () => written++,
    );
    onWork?.({ sourceOwnerIndexNodesWritten: written });
    return new SourceOwnerIndex(root);
  }
}
