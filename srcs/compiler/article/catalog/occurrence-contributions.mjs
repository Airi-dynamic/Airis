import { measuredSequence } from "../../kernel/measured-sequence-runtime.mjs";
import { absolutePoint, relativePoint, samePoint } from "../../source/bindings/source-position.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";

/** One occurrence tree for complete deliveries and deferred producer records.
 * Each family owns its native certificates; a wire flag never grants reuse.
 * Source placement belongs to the syntax index, not the shared content. */
export function occurrenceContributions({
  validDocument,
  validPart,
  positionOf,
  withPosition,
  contentOf,
  leafSummary = () => ({}),
  branchSummary = () => ({}),
}) {
  const native = new WeakMap();
  const tree = measuredSequence({
    leaf: (value) => ({
      value,
      ...leafSummary(value.value),
      ordinalSpan: value.ordinalGap,
      authorCount: Number(value.relative !== null),
    }),
    branch: (left, right) => ({
      ...branchSummary(left, right),
      ordinalSpan: left.ordinalSpan + right.ordinalSpan,
      authorCount: left.authorCount + right.authorCount,
    }),
  });
  function* entries(root, from = 0, to = root?.count ?? 0, base = 0, authorBase = 0) {
    if (!root || to <= base || from >= base + root.count) return;
    if (!root.left) {
      const record = root.value;
      yield [base, record.relative ? { ...record, ordinal: authorBase + root.ordinalSpan } : record];
      return;
    }
    yield* entries(root.left, from, to, base, authorBase);
    yield* entries(root.right, from, to, base + root.left.count, authorBase + root.left.ordinalSpan);
  }
  function own(part, ordinal, index, previous = 0) {
    if (!validPart(part)) throw Error("invalid occurrence contribution record");
    const value = immutable(structuredClone(part)),
      content = contentOf(value),
      position = positionOf(value);
    if (!position) return Object.freeze({ value, content, ordinal: null, ordinalGap: 0, relative: null });
    if (!Number.isSafeInteger(ordinal) || ordinal < previous)
      throw Error("unordered contribution occurrence");
    const row = index.at(ordinal);
    if (!row)
      throw Object.assign(Error("contribution has no author occurrence"), {
        code: "CONTRIBUTION_SCOPE_UNAVAILABLE",
      });
    const origin = row.block.position.start;
    return Object.freeze({
      value,
      content,
      ordinal,
      ordinalGap: ordinal - previous,
      ...(row.identity
        ? { occurrence: row.identity + ":" + relativePoint(position.start, origin).offset }
        : {}),
      relative: immutable({
        start: relativePoint(position.start, origin),
        end: relativePoint(position.end, origin),
      }),
    });
  }
  function positioned(record, index) {
    if (!record.relative) return record.value;
    const origin = index.at(record.ordinal).block.position.start;
    const position = {
      start: absolutePoint(record.relative.start, origin),
      end: absolutePoint(record.relative.end, origin),
    };
    const before = positionOf(record.value);
    if (before && samePoint(position.start, before.start) && samePoint(position.end, before.end))
      return record.value;
    return immutable(withPosition(record.value, position));
  }
  const metadata = (document) =>
    Object.fromEntries(
      Object.keys(document)
        .filter((key) => key !== "parts")
        .map((key) => [key, document[key]]),
    );
  function view(meta, root, index, onWork) {
    let complete;
    const document = { ...meta };
    Object.defineProperty(document, "parts", {
      enumerable: true,
      get() {
        if (!complete) {
          complete = Object.freeze([...entries(root)].map(([, record]) => positioned(record, index)));
          onWork?.({ frontendContributionCompatibilityRows: complete.length });
        }
        return complete;
      },
    });
    Object.freeze(document);
    native.set(document, Object.freeze({ root, index }));
    return document;
  }
  function capture(document, index, onWork) {
    if (!validDocument(document)) throw Error("invalid contribution document");
    let previous = 0;
    const records = document.parts.map((part) => {
      const offset = positionOf(part)?.start?.offset;
      const ordinal = index.containing(offset)?.ordinal;
      const record = own(part, ordinal, index, previous);
      if (record.relative) previous = ordinal;
      return record;
    });
    onWork?.({ frontendContributionsCaptured: records.length });
    return view(immutable(structuredClone(metadata(document))), tree.capture(records), index, onWork);
  }
  function replace(document, index, replacements, onWork, header = {}) {
    const base = native.get(document);
    if (!base) throw Error("contribution replacement requires a native plan");
    let root = base.root,
      changed = 0;
    const seen = new Set();
    for (const { partIndex, ordinal, part } of replacements) {
      if (seen.has(partIndex)) throw Error("duplicate contribution replacement");
      seen.add(partIndex);
      const record = [...entries(root, partIndex, partIndex + 1)][0]?.[1];
      if (!record) throw Error("invalid contribution replacement");
      const next = own(part, ordinal, index, record.relative ? record.ordinal - record.ordinalGap : 0);
      if (Boolean(next.relative) !== Boolean(record.relative) || next.ordinalGap !== record.ordinalGap)
        throw Error("contribution topology change requires splice");
      root = tree.replace(root, partIndex, next, () => changed++);
    }
    onWork?.({ frontendContributionNodesChanged: changed, frontendPlanReferenceRows: 0 });
    return view({ ...metadata(document), ...immutable(structuredClone(header)) }, root, index, onWork);
  }
  /** Insert/remove delivery records and adjust only the first retained author
   * boundary. Later ordinals are additive measures, not eagerly shifted fields. */
  function splice(document, index, { from, removed, parts, syntaxShift = 0 }, onWork, header = {}) {
    const base = native.get(document);
    if (!base) throw Error("contribution splice requires a native plan");
    if (
      !Number.isSafeInteger(syntaxShift) ||
      !Number.isSafeInteger(removed) ||
      removed < 0 ||
      !Array.isArray(parts)
    )
      throw Error("invalid contribution splice");
    let changed = 0;
    const observe = () => changed++;
    const [before, rest] = tree.split(base.root, from, observe);
    const [cut, tail] = tree.split(rest, removed, observe);
    let cursor = before?.ordinalSpan ?? 0;
    const records = parts.map(({ part, ordinal }) => {
      const record = own(part, ordinal, index, cursor);
      if (record.relative) cursor = ordinal;
      return record;
    });
    let after = tail;
    if (after?.authorCount) {
      let node = after,
        partIndex = 0,
        localOrdinal = 0;
      while (node.left) {
        if (node.left.authorCount) node = node.left;
        else {
          partIndex += node.left.count;
          localOrdinal += node.left.ordinalSpan;
          node = node.right;
        }
      }
      localOrdinal += node.ordinalSpan;
      const ordinal = (before?.ordinalSpan ?? 0) + (cut?.ordinalSpan ?? 0) + localOrdinal + syntaxShift;
      const ordinalGap = ordinal - cursor;
      if (!Number.isSafeInteger(ordinalGap) || ordinalGap < 0 || !index.at(ordinal))
        throw Error("invalid contribution splice boundary");
      if (ordinalGap !== node.value.ordinalGap)
        after = tree.replace(after, partIndex, Object.freeze({ ...node.value, ordinalGap }), observe);
    }
    const root = tree.join(tree.join(before, tree.capture(records, observe), observe), after, observe);
    onWork?.({ frontendContributionNodesChanged: changed, frontendPlanReferenceRows: 0 });
    return view({ ...metadata(document), ...immutable(structuredClone(header)) }, root, index, onWork);
  }
  function* contributions(document, from = 0, to) {
    const state = native.get(document),
      count = state ? (state.root?.count ?? 0) : document.parts.length;
    to ??= count;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to || to > count)
      throw Error("invalid contribution range");
    if (state)
      for (const [ordinal, record] of entries(state.root, from, to))
        yield {
          ordinal,
          part: positioned(record, state.index),
          content: record.content,
          occurrence: record.occurrence ?? null,
        };
    else for (let ordinal = from; ordinal < to; ordinal++) yield { ordinal, part: document.parts[ordinal] };
  }
  function* payloads(document, { prune = () => false } = {}) {
    const state = native.get(document);
    function* walk(node) {
      if (!node || prune(node)) return;
      if (node.left) {
        yield* walk(node.left);
        yield* walk(node.right);
      } else yield node.value.content;
    }
    if (state) yield* walk(state.root);
    else for (const part of document.parts) yield contentOf(part);
  }
  return Object.freeze({
    capture,
    replace,
    splice,
    contributions,
    payloads,
    leafSummary,
    branchSummary,
    has: (document) => native.has(document),
    native: (document) => native.get(document) ?? null,
    restore: (meta, root, index) => view(immutable(meta), root, index),
  });
}
