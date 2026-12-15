import { measuredSequence } from "../../kernel/measured-sequence-runtime.mjs";
import { joinUnitSymbols, emptyUnitSymbols } from "../../symbols/reader/unit-symbol-contributions.mjs";

/** Source and delivery placement are additive. Group offsets are local to an
 * occurrence; inserting earlier units does not rewrite a retained suffix. */
const sequence = measuredSequence({
  leaf: (value) => ({
    value,
    span: value.gap + value.length,
    partSpan: value.partGap ?? 0,
    partCount: Number(value.partIndex !== undefined),
    symbols: value.symbols ?? emptyUnitSymbols,
  }),
  branch: (left, right) => ({
    span: left.span + right.span,
    partSpan: left.partSpan + right.partSpan,
    partCount: left.partCount + right.partCount,
    symbols: joinUnitSymbols(left.symbols, right.symbols),
  }),
});
function nodeAt(root, index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= (root?.count ?? 0)) return null;
  while (root.left) {
    if (index < root.left.count) root = root.left;
    else {
      index -= root.left.count;
      root = root.right;
    }
  }
  return root;
}
export function unitOrderAt(root, index) {
  const ordinal = index;
  if (!Number.isSafeInteger(index) || index < 0 || index >= (root?.count ?? 0)) return null;
  let parts = 0;
  while (root.left) {
    if (index < root.left.count) root = root.left;
    else {
      index -= root.left.count;
      parts += root.left.partSpan;
      root = root.right;
    }
  }
  const row = root.value;
  return {
    ...row,
    ...(row.partIndex !== undefined ? { partIndex: parts + root.partSpan } : {}),
    ...(row.groupStart !== undefined
      ? { groupFrom: ordinal + row.groupStart, groupTo: ordinal + row.groupEnd }
      : {}),
  };
}
function relative(row, ordinal, previousPart) {
  return {
    ...row,
    partGap: row.partIndex === undefined ? 0 : row.partIndex - previousPart,
    ...(row.groupFrom !== undefined
      ? { groupStart: row.groupFrom - ordinal, groupEnd: row.groupTo - ordinal }
      : {}),
  };
}
export const unitOrder = Object.freeze({
  // Storage has already authenticated these relative placements. Reconstruct
  // the original AVL topology instead of capturing a newly balanced whole tree.
  restoreLeaf(row) {
    const relativeRow = {
      ...row,
      ...(row.partIndex !== undefined ? { partIndex: row.partGap } : {}),
      ...(row.groupStart !== undefined ? { groupFrom: row.groupStart, groupTo: row.groupEnd } : {}),
    };
    return sequence.capture([relative(relativeRow, 0, 0)]);
  },
  restoreBranch(left, right) {
    return sequence.join(left, right);
  },

  capture(rows) {
    let previous = 0;
    return sequence.capture(
      rows.map((row, i) => {
        const next = relative(row, i, previous);
        if (row.partIndex !== undefined) previous = row.partIndex;
        if (!Number.isSafeInteger(next.partGap) || next.partGap < 0)
          throw Error("invalid unit delivery placement");
        return next;
      }),
    );
  },
  replace(root, ordinal, row, observe) {
    const current = unitOrderAt(root, ordinal);
    if (!current) throw Error("invalid unit order replacement");
    const previous = current.partIndex === undefined ? 0 : current.partIndex - current.partGap;
    const next = relative(row, ordinal, previous);
    if (next.partGap !== current.partGap) throw Error("unit order placement change requires splice");
    return sequence.replace(root, ordinal, next, observe);
  },

  splice(root, from, remove, rows, { partShift = 0, followingGap } = {}, observe) {
    if (
      !Number.isSafeInteger(remove) ||
      remove < 0 ||
      !Number.isSafeInteger(partShift) ||
      !Array.isArray(rows)
    )
      throw Error("invalid unit order splice");
    const [before, rest] = sequence.split(root, from, observe),
      [cut, tail] = sequence.split(rest, remove, observe);
    let cursor = before?.partSpan ?? 0;
    const values = rows.map((row, i) => {
      const next = relative(row, from + i, cursor);
      if (!Number.isSafeInteger(next.partGap) || next.partGap < 0)
        throw Error("invalid inserted delivery placement");
      if (row.partIndex !== undefined) cursor = row.partIndex;
      return next;
    });
    let after = tail;
    if (after && followingGap !== undefined) {
      if (!Number.isSafeInteger(followingGap) || followingGap < 0)
        throw Error("invalid following source gap");
      after = sequence.replace(after, 0, { ...nodeAt(after, 0).value, gap: followingGap }, observe);
    }
    if (after?.partCount) {
      let node = after,
        ordinal = 0,
        parts = 0;
      while (node.left) {
        if (node.left.partCount) node = node.left;
        else {
          parts += node.left.partSpan;
          ordinal += node.left.count;
          node = node.right;
        }
      }
      const partGap =
        (before?.partSpan ?? 0) + (cut?.partSpan ?? 0) + parts + node.partSpan + partShift - cursor;
      if (!Number.isSafeInteger(partGap) || partGap < 0) throw Error("invalid following delivery placement");
      if (partGap !== node.value.partGap)
        after = sequence.replace(after, ordinal, { ...node.value, partGap }, observe);
    }
    return sequence.join(sequence.join(before, sequence.capture(values, observe), observe), after, observe);
  },
});

/** Session-owned reverse demand index. Input lookup retains leaf handles, not
 * absolute ordinals. Rank is recovered through the currently accepted tree.
 * New parent edges are installed only at acceptance, never by a trial. */
export class UnitInputIndex {
  #root = null;
  #parents = new WeakMap();
  #inputs = new Map();
  constructor(root, onWork, { pendingInputs } = {}) {
    this.#install(root, onWork);
    const walk = (node) => {
      if (!node) return;
      if (node.left) {
        walk(node.left);
        walk(node.right);
        return;
      }
      const input = node.value.input;
      if (input && (!pendingInputs || pendingInputs.has(input))) this.#add(input, node);
    };
    walk(root);
  }
  #add(input, node) {
    let values = this.#inputs.get(input);
    if (!values) {
      values = new Set();
      this.#inputs.set(input, values);
    }
    values.add(node);
  }
  #remove(input, node) {
    const values = this.#inputs.get(input);
    values?.delete(node);
    if (!values?.size) this.#inputs.delete(input);
  }
  #rank(node, onWork) {
    let ordinal = 0,
      partPrefix = 0,
      steps = 0;
    while (node && node !== this.#root) {
      if (++steps > 64) return null;
      const edge = this.#parents.get(node),
        parent = edge?.parent?.deref();
      if (!parent) return null;
      if (edge.right) {
        ordinal += parent.left.count;
        partPrefix += parent.left.partSpan;
      }
      node = parent;
    }
    onWork?.({ unitInputRankSteps: steps });
    return node && node === this.#root ? { ordinal, partPrefix } : null;
  }
  #install(root, onWork) {
    const edges = [];
    let visited = 0,
      inherited = 0;
    const walk = (node, parent = null, right = false) => {
      if (!node) return;
      visited++;
      edges.push([node, { parent: parent ? new WeakRef(parent) : null, right }]);
      if (this.#root && this.#rank(node)) {
        inherited += node.count;
        return;
      }
      if (node.left) {
        walk(node.left, node);
        walk(node.right, node, true);
      }
    };
    // Check retained subtrees against the old generation before changing edges.
    walk(root);
    for (const [node, edge] of edges) this.#parents.set(node, edge);
    this.#root = root;
    onWork?.({ unitInputIndexNodesVisited: visited, unitInputIndexUnitsInherited: inherited });
  }
  advance(root, changes = [], onWork) {
    const removed = changes.map((change) => [
      change.beforeInput,
      nodeAt(this.#root, change.oldOrdinal ?? change.ordinal),
    ]);
    this.#install(root, onWork);
    for (const [input, node] of removed) if (input) this.#remove(input, node);
    for (const change of changes)
      if (change.after?.kind === "pending") {
        const node = nodeAt(root, change.ordinal);
        if (!node || node.value.input !== change.after.input)
          throw Error("invalid accepted demand occurrence");
        this.#add(change.after.input, node);
      }
  }
  complete(input) {
    this.#inputs.delete(input);
  }
  *get(input, onWork) {
    for (const node of this.#inputs.get(input) ?? []) {
      const rank = this.#rank(node, onWork);
      if (rank && node.value.partIndex !== undefined) yield [rank.partPrefix + node.partSpan, rank.ordinal];
    }
  }
}
