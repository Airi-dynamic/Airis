import { logicalRangeByExtent } from "../../../src/shared/logical/logical-range.mjs";

/** The native edge of an omitted sibling is a source fact. Preserve only its
 * tag/attributes and the edge descendant path; the browser still decides
 * where CSS stops margin collapse. No body or component recipe is copied. */
export function readingFlowEdges({ node, field, attributes, read, signal }) {
  let frontier = new Map();
  const childAt = async function* (entry, from, to, reverse = false) {
    if (!entry.node.children?.count || from >= to) return;
    for await (const child of logicalRangeByExtent(entry.node.children, read, from, to, signal, reverse)) {
      const value = await node(child.value.node);
      yield { node: value, from: entry.from + child.start, parent: entry };
    }
  };
  const edge = async (entry, start) => {
    const value = entry.node;
    if (value.type === "comment") return [];
    if (value.type === "text") {
      const text = value.text && (await field(value.text));
      return text?.trim() ? [{ text: true }] : [];
    }
    const attrs = await attributes(value);
    if (["script", "style", "template", "link", "meta", "base", "title"].includes(value.tag)) return [];
    if (attrs.some(({ name }) => name === "hidden")) {
      // A folded body can become visible without changing source. Its actual
      // sparse native shell owns that state and its own first/last edges;
      // do not skip it and certify a later sibling as this source boundary.
      if (attrs.some(({ name }) => ["data-context-body", "data-section-body"].includes(name)))
        return undefined;
      return [];
    }
    const own = value.tag
      ? [{ tag: value.tag, ...(value.namespace ? { namespace: value.namespace } : {}), attributes: attrs }]
      : [];
    // A complete flow unit supplies its own outside margin. Its internal
    // geometry remains with that component, never with an edge placeholder.
    if (value.layoutRoot) return own.length ? own : undefined;
    for await (const child of childAt(entry, 0, value.span?.count ?? 0, !start)) {
      const nested = await edge(child, start);
      if (nested === undefined) return undefined;
      if (nested.length) return [...own, ...nested];
    }
    return own.length || value.type === "element" || value.type === "fragment" ? own : undefined;
  };
  return {
    retain(keys) {
      frontier = new Map([...frontier].filter(([key]) => keys.has(key)));
    },
    async forEntry(entry) {
      const known = frontier.get(entry.node.key);
      const identity = [
        entry.node.children?.digest,
        entry.node.attributes?.digest,
        entry.parent?.node.children?.digest,
      ];
      if (known && known.identity.every((value, index) => value === identity[index])) return known.result;
      const result = {};
      for (const [name, start] of entry.node.layoutRoot
        ? []
        : [
            ["first", true],
            ["last", false],
          ]) {
        for await (const child of childAt(entry, 0, entry.node.span?.count ?? 0, !start)) {
          const value = await edge(child, start);
          if (value === undefined) break;
          if (!value.length) continue;
          result[name] = value;
          break;
        }
      }
      const parent = entry.parent;
      if (parent) {
        const from = entry.from - parent.from,
          to = from + entry.node.span.count;
        for (const [name, begin, end, reverse] of [
          ["previous", 0, from, true],
          ["following", to, parent.node.span.count, false],
        ])
          for await (const child of childAt(parent, begin, end, reverse)) {
            const value = await edge(child, !reverse);
            if (value === undefined) break;
            if (!value.length) continue;
            result[name] = value;
            break;
          }
      }
      frontier.set(entry.node.key, { identity, result });
      return result;
    },
  };
}
