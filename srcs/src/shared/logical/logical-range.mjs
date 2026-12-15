import { canonical } from "../canonical.mjs";

export const LOGICAL_INLINE_BYTES = 4096;
export const logicalRangeRefValid = (ref) =>
  Boolean(
    ref &&
    typeof ref.file === "string" &&
    /^[a-f0-9]{64}$/u.test(ref.digest) &&
    Number.isSafeInteger(ref.count) &&
    ref.count >= 0 &&
    Number.isFinite(ref.extent) &&
    ref.extent >= 0 &&
    (ref.inline === undefined
      ? !ref.file.startsWith("logical-inline:")
      : ref.file === "logical-inline:" + ref.digest && ref.inline && typeof ref.inline === "object"),
  );

/** Small pages travel inside an authenticated parent record. They retain a
 * content address and the identical range grammar; larger pages use ordinary
 * delivery. The bound applies to this representation, never document size. */
export function readInlineLogicalRange(ref, hash) {
  if (ref.inline === undefined) return null;
  if (!logicalRangeRefValid(ref)) throw Error("逻辑内含页地址无效");
  // Inline values also travel through canonical address/state indexes. Their
  // identity must survive object-key reordering in those authenticated parents.
  const bytes = new TextEncoder().encode(canonical(ref.inline));
  if (
    bytes.length > LOGICAL_INLINE_BYTES ||
    (hash(bytes) !== ref.digest && hash(new TextEncoder().encode(JSON.stringify(ref.inline))) !== ref.digest)
  )
    throw Error("逻辑内含页与摘要不一致");
  return checkLogicalRangePage(ref.inline, ref);
}

/** The compiler and browser descend the same authenticated aggregate tree. */
export function checkLogicalRangePage(page, ref) {
  const leaf = Array.isArray(page.rows),
    branch = Array.isArray(page.children),
    masked = page.source !== undefined;
  if (
    page.version !== 1 ||
    page.kind !== "logical-range" ||
    Number(leaf) + Number(branch) + Number(masked) !== 1 ||
    page.count !== ref.count ||
    page.extent !== ref.extent
  )
    throw Error("逻辑目录与版本引用不一致");
  let count = 0,
    extent = 0;
  if (masked) {
    if (
      !logicalRangeRefValid(page.source) ||
      typeof page.mask !== "string" ||
      !page.mask ||
      page.extent !== 0
    )
      throw Error("逻辑显隐范围无效");
    count = page.source.count;
  }
  if (page.rows)
    for (const row of page.rows) {
      if (!Number.isFinite(row.extent) || row.extent < 0) throw Error("逻辑叶范围无效");
      count++;
      extent += row.extent;
    }
  if (page.children)
    for (const child of page.children) {
      if (!logicalRangeRefValid(child) || child.count < 1) throw Error("逻辑子目录无效");
      count += child.count;
      extent += child.extent;
    }
  if (count !== ref.count || extent !== ref.extent) throw Error("逻辑目录聚合不一致");
  return page;
}

/** @param {{from?: number, to?: number, signal?: AbortSignal, prefetch?: boolean}} [options] */
export async function* logicalRangeRows(root, read, options = {}) {
  const { from = 0, to = root.count, signal, prefetch = false } = options;
  if (
    !logicalRangeRefValid(root) ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to < from ||
    to > root.count
  )
    throw Error("逻辑记录范围无效");
  async function* visit(ref, ordinal, start, suppressed = false, prepared) {
    signal?.throwIfAborted();
    if (ordinal >= to || ordinal + ref.count <= from) return;
    const page = checkLogicalRangePage(await (prepared ?? read(ref)), ref);
    if (page.source) yield* visit(page.source, ordinal, start, true);
    else if (page.children) {
      const children = [];
      for (const child of page.children) {
        if (ordinal < to && ordinal + child.count > from) {
          const prepared = prefetch ? Promise.resolve().then(() => read(child)) : undefined;
          // A later sibling's error is delivered when the traversal reaches it.
          prepared?.catch(() => {});
          children.push({ child, ordinal, start, prepared });
        }
        ordinal += child.count;
        if (!suppressed) start += child.extent;
      }
      for (const child of children)
        yield* visit(child.child, child.ordinal, child.start, suppressed, child.prepared);
    } else
      for (const row of page.rows) {
        signal?.throwIfAborted();
        if (ordinal >= from && ordinal < to)
          yield { ordinal, start, extent: suppressed ? 0 : row.extent, value: row.value };
        ordinal++;
        if (!suppressed) start += row.extent;
      }
  }
  yield* visit(root, 0, 0);
}

/** Sum the requested records themselves, using covered subtree aggregates.
 * Subtracting two document prefixes can turn an exactly empty interval into
 * a nonzero rounding residue when those prefixes follow different tree paths. */
export async function logicalRangeExtent(root, read, from, to, signal) {
  if (
    !logicalRangeRefValid(root) ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to < from ||
    to > root.count
  )
    throw Error("逻辑记录范围无效");
  async function visit(ref, ordinal) {
    signal?.throwIfAborted();
    if (from === to || ordinal >= to || ordinal + ref.count <= from || ref.extent === 0) return 0;
    if (from <= ordinal && ordinal + ref.count <= to) return ref.extent;
    const page = checkLogicalRangePage(await read(ref), ref);
    let extent = 0;
    if (page.children)
      for (const child of page.children) {
        extent += await visit(child, ordinal);
        ordinal += child.count;
      }
    else if (page.rows)
      for (const row of page.rows) {
        if (ordinal >= from && ordinal < to) extent += row.extent;
        ordinal++;
      }
    return extent;
  }
  return visit(root, 0);
}

/** Spatial traversal skips zero-extent subtrees, including collapsed chapters.
 * Returning one viewport never enumerates every hidden row between its ends. */
export async function* logicalRangeByExtent(root, read, from, to, signal, reverse = false) {
  if (!logicalRangeRefValid(root) || !Number.isFinite(from) || !Number.isFinite(to) || to < from)
    throw Error("逻辑空间范围无效");
  async function* visit(ref, ordinal, start) {
    signal?.throwIfAborted();
    if (!ref.extent || start >= to || start + ref.extent <= from) return;
    const page = checkLogicalRangePage(await read(ref), ref);
    if (reverse) {
      ordinal += ref.count;
      start += ref.extent;
    }
    if (page.children)
      for (const child of reverse ? page.children.slice().reverse() : page.children) {
        if (reverse) {
          ordinal -= child.count;
          start -= child.extent;
        }
        yield* visit(child, ordinal, start);
        if (!reverse) {
          ordinal += child.count;
          start += child.extent;
        }
      }
    else if (page.rows)
      for (const row of reverse ? page.rows.slice().reverse() : page.rows) {
        if (reverse) {
          ordinal--;
          start -= row.extent;
        }
        if (row.extent && start < to && start + row.extent > from)
          yield { ordinal, start, extent: row.extent, value: row.value };
        if (!reverse) {
          ordinal++;
          start += row.extent;
        }
      }
  }
  yield* visit(root, 0, 0);
}

/** Rewrite only paths containing changed records. Geometry and other mutable
 * reader projections use the same count/extent pages as published directories;
 * neither a point correction nor a batch needs an all-record array. The
 * caller owns immutable page storage and publishes the returned root once. */
export async function replaceLogicalRangeRows(root, changes, read, write, signal) {
  if (!logicalRangeRefValid(root)) throw Error("逻辑目录引用无效");
  const edits = [...changes].sort((left, right) => left.ordinal - right.ordinal);
  for (let index = 0; index < edits.length; index++) {
    const edit = edits[index];
    if (
      !Number.isSafeInteger(edit.ordinal) ||
      edit.ordinal < 0 ||
      edit.ordinal >= root.count ||
      !Number.isFinite(edit.extent) ||
      edit.extent < 0 ||
      (index && edit.ordinal === edits[index - 1].ordinal)
    )
      throw Error("逻辑记录更新范围无效");
  }
  async function visit(ref, ordinal, from, to) {
    signal?.throwIfAborted();
    if (from === to) return ref;
    const page = checkLogicalRangePage(await read(ref), ref);
    let extent = 0,
      next;
    if (page.source) {
      const source = await visit(page.source, ordinal, from, to);
      next = { version: 1, kind: "logical-range", count: ref.count, extent: 0, mask: page.mask, source };
    } else if (page.rows) {
      const rows = page.rows.slice();
      for (let index = from; index < to; index++) {
        const edit = edits[index],
          slot = edit.ordinal - ordinal;
        rows[slot] = {
          value: Object.hasOwn(edit, "value") ? edit.value : rows[slot].value,
          extent: edit.extent,
        };
      }
      for (const row of rows) extent += row.extent;
      next = { version: 1, kind: "logical-range", count: ref.count, extent, rows };
    } else {
      const children = [];
      let cursor = from;
      for (const child of page.children) {
        const end = cursor;
        while (cursor < to && edits[cursor].ordinal < ordinal + child.count) cursor++;
        const revised = await visit(child, ordinal, end, cursor);
        children.push(revised);
        extent += revised.extent;
        ordinal += child.count;
      }
      next = { version: 1, kind: "logical-range", count: ref.count, extent, children };
    }
    signal?.throwIfAborted();
    const result = await write(next);
    if (!logicalRangeRefValid(result)) throw Error("逻辑目录写入引用无效");
    checkLogicalRangePage(next, result);
    return result;
  }
  return visit(root, 0, 0, edits.length);
}

/** A disclosure masks a logical interval by wrapping whole covered subtrees.
 * Nested disclosures keep their own wrappers under the outer one. Reopening
 * removes only this identity; it never expands a hidden descendant. */
export function maskLogicalRange(root, from, to, mask, hidden, read, write, signal) {
  return maskLogicalRangeBatch(root, [{ from, to, hidden }], mask, read, write, signal);
}

/** Sorted, disjoint edits share one ancestor traversal. The caller supplies a
 * bounded batch; neither the document's rows nor all its differences are
 * collected here. Existing disclosure wrappers retain their own identities. */
export async function maskLogicalRangeBatch(root, changes, mask, read, write, signal) {
  if (!logicalRangeRefValid(root) || typeof mask !== "string" || !mask) throw Error("逻辑显隐更新范围无效");
  let previous = 0;
  for (const change of changes) {
    if (
      !Number.isSafeInteger(change.from) ||
      !Number.isSafeInteger(change.to) ||
      change.from < previous ||
      change.to < change.from ||
      change.to > root.count ||
      typeof change.hidden !== "boolean"
    )
      throw Error("逻辑显隐更新范围无效");
    previous = change.to;
  }
  const edits = changes.filter((change) => change.from < change.to),
    save = async (page) => {
      signal?.throwIfAborted();
      const result = await write(page);
      if (!logicalRangeRefValid(result)) throw Error("逻辑显隐写入引用无效");
      checkLogicalRangePage(page, result);
      return result;
    },
    cover = async (ref) => {
      const page = checkLogicalRangePage(await read(ref), ref);
      return page.source && page.mask === mask
        ? ref
        : save({ version: 1, kind: "logical-range", count: ref.count, extent: 0, mask, source: ref });
    },
    all = (from, to, hidden) => {
      for (let at = from; at < to; at++) if (edits[at].hidden !== hidden) return false;
      return true;
    };
  async function visit(ref, ordinal, from, to, covered = false) {
    signal?.throwIfAborted();
    const end = ordinal + ref.count;
    while (from < to && edits[from].to <= ordinal) from++;
    while (to > from && edits[to - 1].from >= end) to--;
    if (from === to) return covered ? cover(ref) : ref;
    const page = checkLogicalRangePage(await read(ref), ref),
      first = edits[from],
      complete = from + 1 === to && first.from <= ordinal && end <= first.to;
    if (page.source) {
      if (page.mask === mask) {
        if (all(from, to, true)) return ref;
        // Keep the inherited mask outside restored intervals, distributing
        // it along boundary paths. A different disclosure remains untouched.
        return visit(page.source, ordinal, from, to, true);
      }
      const source = await visit(page.source, ordinal, from, to, covered);
      if (source === page.source) return ref;
      return save({ ...page, source });
    }
    if (complete && first.hidden)
      return save({ version: 1, kind: "logical-range", count: ref.count, extent: 0, mask, source: ref });
    if (complete) covered = false;
    if (page.rows) {
      // Boundary leaves split once for the whole batch. Their records and
      // order stay intact; later masks/corrections use the same directory.
      if (!covered && all(from, to, false)) return ref;
      const groups = [];
      let at = from;
      for (const row of page.rows) {
        while (at < to && edits[at].to <= ordinal) at++;
        const hidden = at < to && edits[at].from <= ordinal ? edits[at].hidden : covered;
        let group = groups.at(-1);
        if (!group || group.hidden !== hidden) {
          group = { hidden, rows: [], extent: 0 };
          groups.push(group);
        }
        group.rows.push(row);
        group.extent += row.extent;
        ordinal++;
      }
      if (groups.length === 1) return groups[0].hidden ? cover(ref) : ref;
      const children = [];
      for (const group of groups) {
        const source = await save({
          version: 1,
          kind: "logical-range",
          count: group.rows.length,
          extent: group.extent,
          rows: group.rows,
        });
        children.push(
          group.hidden
            ? await save({
                version: 1,
                kind: "logical-range",
                count: source.count,
                extent: 0,
                source,
                mask,
              })
            : source,
        );
      }
      return save({
        version: 1,
        kind: "logical-range",
        count: ref.count,
        extent: children.reduce((sum, child) => sum + child.extent, 0),
        children,
      });
    }
    const children = [];
    let changed = false;
    for (const child of page.children) {
      const next = await visit(child, ordinal, from, to, covered);
      children.push(next);
      changed ||= next !== child;
      ordinal += child.count;
    }
    if (!changed) return ref;
    return save({
      version: 1,
      kind: "logical-range",
      count: ref.count,
      extent: children.reduce((sum, child) => sum + child.extent, 0),
      children,
    });
  }
  return visit(root, 0, 0, edits.length);
}
