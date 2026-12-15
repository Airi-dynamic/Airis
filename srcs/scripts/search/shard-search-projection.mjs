/** Alternate page-search projections for a virtualized tree's source toggle.
 * Reuses the canonical text walker and exact DOM paths. No global-index text
 * is removed, and no browser has to hydrate the document to hide source labels.
 */
import { parseFragment } from "parse5";
import { projectSearch } from "../../src/shared/search/search-projection.mjs";
import { htmlSearchAdapter } from "./search-html-adapter.mjs";
const attr = (node, name) => node.attrs?.find((a) => a.name === name)?.value ?? null;
const classes = (node) => (attr(node, "class") ?? "").split(/\s+/);
const sourceVisibility = (block, node) => {
  const names = classes(node),
    kinds = classes(block);
  if (names.includes("xt-tree-sources")) return "hidden";
  if (kinds.includes("matrix") && names.includes("mx-sources")) return "none";
  if (
    kinds.includes("timeline") &&
    names.some((name) => ["tl-files", "tl-locs", "xt-file", "xt-loc"].includes(name))
  ) {
    for (let parent = node.parentNode; parent && parent !== block; parent = parent.parentNode)
      if (classes(parent).includes("tl-scroll")) return "none";
  }
  return undefined;
};
export function treeSourceProjections(block, { source, mapOffset, onWork = null }) {
  const sourceLabel = (node) => sourceVisibility(block, node);
  const excluded = new WeakSet();
  const ids = new WeakMap();
  const ownerId = (node) => {
    if (ids.has(node)) return ids.get(node);
    const loc = node.sourceCodeLocation?.startTag;
    let value;
    if (loc) {
      const opening = source.slice(mapOffset(loc.startOffset), mapOffset(loc.endOffset));
      if (/\sdata-search-owner(?:\s|=|>)/.test(opening)) {
        const encoded = /\bid="([^"]+)"/.exec(opening)?.[1];
        if (encoded)
          value = encoded.includes("&")
            ? attr(parseFragment(`<i id="${encoded}"></i>`).childNodes[0], "id")
            : encoded;
      }
    }
    ids.set(node, value);
    return value;
  };
  const nearest = (node) => {
    for (let n = node; n; n = n.parentNode) if (ownerId(n)) return n;
  };
  const affected = new Set(),
    sourceTexts = new WeakSet(),
    visibility = new WeakMap(),
    pending = [[block, false, "visible", false]];
  while (pending.length) {
    const [node, parentHidden, inherited, parentExcluded] = pending.pop(),
      hidden = parentHidden || sourceLabel(node);
    const displayNone = parentExcluded || sourceLabel(node) === "none";
    if (displayNone) excluded.add(node);
    const ownVisibility =
      /visibility\s*:\s*(hidden|collapse|visible)/i.exec(attr(node, "style") ?? "")?.[1] ??
      (sourceLabel(node) === "hidden" ? "hidden" : inherited);
    visibility.set(node, ownVisibility);
    if (sourceLabel(node)) {
      const owner = nearest(node);
      // Preserve every previous local row, including empty source shells.
      // Only a shell's unrelated article/section ancestor is excluded here;
      // canonical text discovery below restores any actually affected one.
      for (let parent = owner; parent; parent = parent.parentNode) {
        if (parent === block) {
          affected.add(owner);
          break;
        }
      }
    }
    if (hidden && node.nodeName === "#text") sourceTexts.add(node);
    if (hidden && ownerId(node)) affected.add(node);
    for (const child of node.childNodes ?? []) pending.push([child, hidden, ownVisibility, displayNone]);
  }
  // A metadata shell often has no search owner of its own. Its nearest owner
  // can therefore be the entire article, even though every actual source
  // label is owned by a local row. Promoting that shell walks the full article
  // once per graph and generates unrelated article updates. Discover owners
  // through the canonical searchable text refs instead. An ancestor really
  // owning source text is retained; empty/ignored icons never manufacture one.
  let discoverySegments = 0;
  for (const segment of projectSearch(block, {
    ...htmlSearchAdapter,
    visibility: (node) => (sourceLabel(node) ? "visible" : undefined),
  })) {
    if (!segment) continue;
    discoverySegments++;
    let hasSource = false;
    for (const text of segment.refs) {
      if (!sourceTexts.has(text)) continue;
      hasSource = true;
      const owner = nearest(text);
      if (owner) affected.add(owner);
    }
    if (hasSource) {
      // Mixed inline text can be owned by its common ancestor, even when an
      // authored nested element also carries a search-owner ID. Match the
      // canonical producer's first/last-text owner boundary as well.
      let common = segment.refs[0].parentNode;
      const last = segment.refs.at(-1).parentNode;
      if (common !== last) {
        const ancestors = new Set();
        for (let node = last; node; node = node.parentNode) ancestors.add(node);
        while (common && !ancestors.has(common)) common = common.parentNode;
      }
      const owner = nearest(common);
      if (owner) affected.add(owner);
    }
  }
  const updates = [];
  for (const owner of affected) {
    const id = ownerId(owner);
    let ancestorFolded = false;
    for (
      let child = owner, parent = owner.parentNode;
      parent && parent !== block.parentNode;
      child = parent, parent = parent.parentNode
    ) {
      if (
        (parent.tagName === "details" && attr(parent, "open") === null && child.tagName !== "summary") ||
        (attr(parent, "hidden") !== null && attr(parent, "data-search-folded") !== null)
      )
        ancestorFolded = true;
    }
    const adapter = {
      ...htmlSearchAdapter,
      excluded: (node, collapsible) => excluded.has(node) || htmlSearchAdapter.excluded?.(node, collapsible),
      visibility: (node) => (node === owner || sourceLabel(node) ? visibility.get(node) : undefined),
    };
    const segments = [];
    for (const segment of projectSearch(owner, adapter)) {
      if (!segment) continue;
      const first = segment.refs.find(Boolean),
        closest = nearest(first.parentNode);
      if (closest && closest !== owner) continue;
      const a = [];
      for (let node = first; node !== owner; node = node.parentNode) {
        const index = node.parentNode.childNodes.indexOf(node);
        if (index < 0) throw Error("invalid alternate search locator");
        a.push(index);
      }
      const { refs, ...value } = segment;
      segments.push({
        ...value,
        id: `${id}:${segment.id}`,
        o: id,
        a: a.reverse(),
        ...(ancestorFolded ? { folded: true } : {}),
      });
    }
    updates.push({ owner: id, segments });
  }
  onWork?.({ affectedOwners: affected.size, discoverySegments });
  return updates.sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
}
