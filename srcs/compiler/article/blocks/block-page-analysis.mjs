import { parseFragment } from "parse5";
import { independentWebUnitRoot } from "../regions/web-unit-boundary.mjs";
import { projectSearch, searchFoldDependencies } from "../../../src/shared/search/search-projection.mjs";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";
import { searchMetadata } from "../../../scripts/search/search-metadata.mjs";
import { htmlSearchLocators } from "../../../scripts/search/search-html-locators.mjs";
import { captureReadingRuns, captureReadingLayout } from "../../../render/reader/reading-presentation.mjs";
import {
  logicalStructureKind,
  nativeFormattingTextRoot,
} from "../../../src/shared/logical/logical-structure-policy.mjs";
import { logicalNativeTextPolicy } from "../../../src/shared/logical/logical-text-policy.mjs";
import { sourceOwnerIds } from "../../../scripts/authoring/source/source-id-index.mjs";
import { nativeFormattingTextUnits } from "../../logical/logical-formatting-fields.mjs";

const attr = htmlSearchAdapter.attr;
const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const rawTextTags = new Set("script style textarea title xmp iframe noembed noframes".split(" "));
const protectedClasses = new Set([
  "custom-block",
  "filetree",
  "callchain",
  "timeline",
  "matrix",
  "ownership",
  "gauge",
  "bytelayout",
]);
const loc = (value) =>
  value && {
    startOffset: value.startOffset,
    endOffset: value.endOffset,
    ...(value.startTag
      ? { startTag: { startOffset: value.startTag.startOffset, endOffset: value.startTag.endOffset } }
      : {}),
    ...(value.endTag
      ? { endTag: { startOffset: value.endTag.startOffset, endOffset: value.endTag.endOffset } }
      : {}),
  };
const copyNode = (node) => ({
  nodeName: node.nodeName,
  ...(node.tagName ? { tagName: node.tagName, namespaceURI: node.namespaceURI, attrs: node.attrs } : {}),
  ...(node.value !== undefined ? { value: node.value } : {}),
  ...(node.data !== undefined ? { data: node.data } : {}),
  ...(node.sourceCodeLocation ? { sourceCodeLocation: loc(node.sourceCodeLocation) } : {}),
});
const visibilityInside = (first, root) => {
  for (let node = first.parentNode; node; node = node.parentNode) {
    const value = /visibility\s*:\s*(hidden|collapse|visible)/i.exec(attr(node, "style") ?? "")?.[1];
    if (value) return value;
    if (node === root) break;
  }
  return null;
};

/** Heavy DOM stays in its block worker. Two compact views leave the worker:
 * canonical search events/locators and a conservative shard planning tree. */
export function analyzePageRegion({
  html,
  ordinal,
  minShardBudget = 131072,
  certifyBoundary = false,
  searchOnly = false,
}) {
  const started = performance.now();
  const parsed = parseFragment(html, { sourceCodeLocationInfo: true });
  const root = parsed.childNodes[0];
  if (parsed.childNodes.length !== 1) throw Error("page region is not a closed HTML element");
  return analyzeStructuredPageRegion({
    html,
    root,
    ordinal,
    minShardBudget,
    certifyBoundary,
    searchOnly,
    started,
    parseMs: performance.now() - started,
  });
}

/** Existing search/shard analysis, also used by certified generated HAST.
 * The caller supplies generated HTML offsets, never authored Markdown offsets. */
export function analyzeStructuredPageRegion({
  html,
  root,
  ordinal,
  minShardBudget = 131072,
  certifyBoundary = false,
  searchOnly = false,
  started = performance.now(),
  parseMs = 0,
}) {
  if (
    !root?.sourceCodeLocation?.endTag ||
    root.sourceCodeLocation.startOffset !== 0 ||
    root.sourceCodeLocation.endOffset !== html.length
  )
    throw Error("page region is not a closed HTML element");
  const owners = [],
    ownerIds = new Map(),
    events = [],
    pendingHeadings = [];
  const headings = new WeakSet();
  const { pathOf } = htmlSearchLocators("lazy");
  const adapter = {
    ...htmlSearchAdapter,
    attr(node, name) {
      const value = attr(node, name);
      if (name === "id" && value && /^h[1-6]$/.test(node.tagName) && !headings.has(node)) {
        headings.add(node);
        pendingHeadings.push({
          kind: "heading",
          tag: node.tagName,
          id: value,
          text: htmlSearchAdapter.heading(node),
          visibility: visibilityInside(node, root),
        });
      }
      return value;
    },
  };
  for (const segment of projectSearch(root, adapter)) {
    events.push(...pendingHeadings.splice(0));
    if (!segment) continue;
    const refs = segment.refs.filter(Boolean),
      first = refs[0],
      last = refs.at(-1);
    let owner = first.parentNode;
    if (owner !== last.parentNode) {
      const ancestors = new Set();
      for (let n = last; n; n = n.parentNode) ancestors.add(n);
      while (!ancestors.has(owner)) owner = owner.parentNode;
    }
    if (!ownerIds.has(owner)) {
      ownerIds.set(owner, owners.length);
      owners.push(copyNode(owner));
    }
    events.push({
      kind: "segment",
      text: segment.txt,
      folded: Boolean(segment.folded),
      folds: searchFoldDependencies(first, root, adapter),
      owner: ownerIds.get(owner),
      path: pathOf(first, owner),
      metadata: searchMetadata(first, attr),
      visibility: visibilityInside(first, root),
    });
  }
  const projectionMs = performance.now() - started - parseMs;
  events.push(...pendingHeadings.splice(0));
  let closedMarkup = certifyBoundary,
    originalNodes = 0,
    pruned = 0;
  const classKinds = new Map([["", 0]]);
  const classKind = (node) => {
    const name = attr(node, "class") ?? "";
    let kind = classKinds.get(name);
    if (kind === undefined) {
      const classes = name.split(/\s+/u);
      kind =
        Number(classes.some((name) => protectedClasses.has(name))) |
        (classes.includes("section-body") ? 2 : 0);
      classKinds.set(name, kind);
    }
    return kind;
  };
  // These trees cannot contain any resident geometry/heading/window. Below
  // 1KiB even the maximum owner additions cannot trigger shard recursion.
  const compact = (
    node,
    protectedParent = false,
    listScope = false,
    definitionScope = false,
    structure = null,
    formattingParent = false,
    preformatted = false,
  ) => {
    originalNodes++;
    // A closed root alone is insufficient: <div><b>x</div> leaves HTML5 active
    // formatting that can affect the next unit. Prove explicit element closure
    // while the existing traversal still has the complete parse tree. Repaired
    // or implied elements conservatively stay in the page's HTML5 boundary.
    if (
      certifyBoundary &&
      node.tagName &&
      (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !voidTags.has(node.tagName))
    ) {
      const at = node.sourceCodeLocation;
      const foreignSelfClosing =
        node.namespaceURI !== "http://www.w3.org/1999/xhtml" &&
        at?.startTag &&
        /\/\s*>$/u.test(html.slice(at.startTag.startOffset, at.startTag.endOffset));
      if (!at?.endTag && !foreignSelfClosing) closedMarkup = false;
      // Ignored end tags may disappear into gaps or into a joined text node.
      // They must not become invisible proof that a unit cannot close a caller.
      if (at?.startTag) {
        let cursor = at.startTag.endOffset;
        const end = at.endTag?.startOffset ?? at.endOffset;
        for (const child of node.childNodes ?? []) {
          const childAt = child.sourceCodeLocation;
          if (!childAt || childAt.startOffset < cursor || childAt.endOffset > end) closedMarkup = false;
          else {
            if (/\S/u.test(html.slice(cursor, childAt.startOffset))) closedMarkup = false;
            if (
              child.nodeName === "#text" &&
              !rawTextTags.has(node.tagName) &&
              /<[!?/A-Za-z]/u.test(html.slice(childAt.startOffset, childAt.endOffset))
            )
              closedMarkup = false;
            cursor = childAt.endOffset;
          }
        }
        if (/\S/u.test(html.slice(cursor, end))) closedMarkup = false;
      }
    }
    // A bare li/dt/dd can close a caller's corresponding item despite having
    // a closed isolated parse. Require a list scope within this unit itself.
    if (
      certifyBoundary &&
      ((node.tagName === "li" && !listScope) || (["dt", "dd"].includes(node.tagName) && !definitionScope))
    )
      closedMarkup = false;
    structure = logicalStructureKind((name) => attr(node, name), structure);
    if (attr(node, "data-diagram") !== null) structure = "diagram";
    // Keep only a short formatting field's children available to the common
    // placed-recipe exporter. Pruning its inner code/span nodes first would
    // force that field back through physical shard slices and extra nodes.
    const location = node.sourceCodeLocation,
      formatting =
        formattingParent ||
        Boolean(
          location &&
          location.endOffset - location.startOffset <= 4096 &&
          nativeFormattingTextUnits(node, structure, 4096) !== null,
        );
    const kind = classKind(node),
      protectedNode = protectedParent || Boolean(kind & 1);
    const childListScope = listScope || node.tagName === "ul" || node.tagName === "ol";
    const childDefinitionScope = definitionScope || node.tagName === "dl";
    return {
      node,
      kind,
      protectedNode,
      childListScope,
      childDefinitionScope,
      structure,
      formatting,
      preformatted: preformatted || node.tagName === "pre",
      children: [],
      next: 0,
    };
  };
  const complete = ({ node, kind, protectedNode, structure, formatting, preformatted, children }) => {
    const count = Number(ownerIds.has(node)) + children.reduce((n, c) => n + c.owners, 0);
    const ownPure =
      node.nodeName === "#text" ||
      node.nodeName === "#comment" ||
      ((node.tagName === "span" || node.tagName === "code") &&
        kind === 0 &&
        attr(node, "data-review-diff") === null &&
        attr(node, "data-chain") === null &&
        attr(node, "data-diagram") === null);
    const pure = ownPure && children.every((child) => child.pure);
    const location = node.sourceCodeLocation;
    const leaf =
      !protectedNode &&
      !formatting &&
      pure &&
      children.length > 0 &&
      location &&
      location.endOffset - location.startOffset + count * 96 < minShardBudget;
    if (leaf) pruned++;
    const retained = 1 + (leaf ? 0 : children.reduce((n, c) => n + c.retained, 0));
    if (node.content) {
      // Region selection excludes template parents; never silently drop one.
      throw Error("template content requires the compatible page parser");
    }
    const textPolicy = logicalNativeTextPolicy(
      node.tagName,
      (name) => attr(node, name),
      node.attrs?.map((row) => row.name),
      structure,
    );
    return {
      source: node,
      children,
      leaf,
      pure,
      owners: count,
      retained,
      nativeDiagrams: attr(node, "data-diagram") !== null || children.some((child) => child.nativeDiagrams),
      structure,
      preformatted,
      nativeText:
        textPolicy === "ignore" || (textPolicy === "text" && children.every((child) => child.nativeText)),
    };
  };
  // Preserve the same pre-order closure proof and post-order reductions,
  // using only the active ancestor path rather than a JavaScript call stack.
  let shard;
  const frontier = [compact(root)];
  while (frontier.length) {
    const current = frontier.at(-1),
      children = current.node.childNodes ?? [];
    if (current.next < children.length) {
      frontier.push(
        compact(
          children[current.next++],
          current.protectedNode,
          current.childListScope,
          current.childDefinitionScope,
          current.structure,
          current.formatting,
          current.preformatted,
        ),
      );
      continue;
    }
    const completed = complete(current);
    frontier.pop();
    if (frontier.length) frontier.at(-1).children.push(completed);
    else shard = completed;
  }
  // Parent pruning can discard all child projections. Construct compact nodes
  // and reading runs only after that decision, while the complete DOM above
  // still supplies the same closure proof and node/owner counts.
  const projection = (entry) => {
    const result = copyNode(entry.source);
    if (entry.nativeDiagrams) result.compiledNativeDiagrams = true;
    if (entry.leaf) {
      result.compiledPruned = true;
      result.compiledReadingLayout = captureReadingLayout(entry.source, entry.preformatted);
      // Range views still need authored aliases below a pruned inline tree.
      // Retain names while the accepted source is here, without restoring its
      // text/colour projection or reparsing a delivery in the page exporter.
      const aliases = sourceOwnerIds(
        html.slice(entry.source.sourceCodeLocation.startOffset, entry.source.sourceCodeLocation.endOffset),
      );
      const pending = [entry.source];
      while (pending.length) {
        const child = pending.pop(),
          id = attr(child, "id");
        if (id) aliases.push(id);
        for (const nested of child.childNodes ?? []) pending.push(nested);
      }
      result.compiledOwnerIds = [...new Set(aliases)];
      if (!searchOnly) result.compiledReadingRuns = captureReadingRuns(entry.source);
    } else {
      result.childNodes = [];
      const location = entry.source.sourceCodeLocation;
      if (
        location &&
        location.endOffset - location.startOffset <= minShardBudget &&
        (["p", "pre"].includes(entry.source.tagName) ||
          nativeFormattingTextRoot(entry.source.tagName, (name) => attr(entry.source, name), entry.structure))
      ) {
        // Legacy source addresses also include id="..." inside comments,
        // Text and attribute spellings. Capture their original bytes while
        // present; a later native serializer must not invent or erase them.
        const aliases = sourceOwnerIds(html.slice(location.startOffset, location.endOffset));
        if (aliases.length) result.compiledFormattingOwnerIds = [...new Set(aliases)];
      }
    }
    return result;
  };
  const materialize = (entry) => {
    const result = projection(entry),
      frontier = [{ entry, result, next: 0 }];
    while (frontier.length) {
      const current = frontier.at(-1);
      if (current.entry.leaf || current.next === current.entry.children.length) {
        frontier.pop();
        continue;
      }
      const child = current.entry.children[current.next++],
        rendered = projection(child);
      current.result.childNodes.push(rendered);
      if (!child.leaf && child.children.length) frontier.push({ entry: child, result: rendered, next: 0 });
    }
    return result;
  };
  const retainedNodes = shard.retained;
  return {
    version: 1,
    readingVersion: 2,
    ordinal,
    htmlUnits: html.length,
    closedMarkup,
    nativeText: shard.nativeText,
    nativeDiagrams: shard.nativeDiagrams,
    nativeFormattingAliases: 1,
    readingLayout: captureReadingLayout(root),
    root: copyNode(root),
    owners,
    events,
    shard: materialize(shard),
    minShardBudget,
    timings: { parseMs, projectionMs, totalMs: performance.now() - started },
    counts: { originalNodes, retainedNodes, pruned },
  };
}

/** Source ranges are only accepted for canonical closed generated markup.
 * HTML5 repair-sensitive parents and raw-text contents remain in the skeleton. */
export function findPageRegions(source, { onReject, preparedUnits = [], onWork } = {}) {
  const reject = (offset, reason, extra = {}) => {
    onReject?.({ offset, reason, ...extra });
    return null;
  };
  const token = /<!--[\s\S]*?-->|<\/?[A-Za-z][^"'<>]*(?:(?:"[^"]*"|'[^']*')[^"'<>]*)*>/gu;
  const unsafe = new Set(
    "svg math table select option template script style textarea title xmp plaintext iframe noembed noframes".split(
      " ",
    ),
  );
  // These containers do not change the HTML insertion mode of a closed block.
  // In particular, a prepared div cannot be substituted while inside a p,
  // formatting element, table, raw-text or foreign-content context. Retaining
  // that markup in the skeleton lets parse5 apply the actual HTML5 rules.
  const containers = new Set(
    "article section div main aside nav header footer blockquote details figure figcaption li dd dt ul ol dl".split(
      " ",
    ),
  );
  let priorEnd = 0;
  for (const unit of preparedUnits) {
    if (
      !Number.isSafeInteger(unit.from) ||
      !Number.isSafeInteger(unit.to) ||
      unit.from < priorEnd ||
      unit.to <= unit.from ||
      unit.to > source.length ||
      unit.value?.htmlUnits !== unit.to - unit.from
    )
      throw Error("invalid ordered prepared Web unit range");
    priorEnd = unit.to;
  }
  const stack = [],
    ranges = [];
  let active = null,
    preparedIndex = 0,
    unprovenEnd = 0,
    literalEnd = 0,
    skippedUnits = 0,
    reused = 0;
  for (let match; (match = token.exec(source));) {
    const text = match[0];
    if (preparedUnits.length && /<[!?/A-Za-z]/u.test(source.slice(literalEnd, match.index)))
      return reject(literalEnd, "noncanonical-literal-markup");
    literalEnd = token.lastIndex;
    if (text.startsWith("<!--")) {
      const comment = text.slice(4, -3);
      if (preparedUnits.length && (/^(?:>|->)/u.test(comment) || comment.includes("--")))
        return reject(match.index, "noncanonical-literal-comment");
      continue;
    }
    const m = /^<(\/?)([A-Za-z][^\s/>]*)/u.exec(text);
    if (!m) return reject(match.index, "invalid-tag");
    const tag = m[2].toLowerCase(),
      close = Boolean(m[1]);
    while (preparedUnits[preparedIndex]?.from < match.index) preparedIndex++;
    const prepared = preparedUnits[preparedIndex];
    if (prepared?.from === match.index && prepared.value.closedMarkup !== true) unprovenEnd = prepared.to;
    const compatibleParent = stack.at(-1)?.compatible ?? true;
    if (
      !close &&
      prepared?.from === match.index &&
      prepared.value.closedMarkup === true &&
      prepared.reusable !== false &&
      !active &&
      compatibleParent &&
      !stack.at(-1)?.blocked &&
      independentWebUnitRoot(tag) &&
      prepared.value.root.tagName === tag
    ) {
      ranges.push({
        from: prepared.from,
        to: prepared.to,
        analysis: prepared.value,
        ancestors: stack.map((frame) => frame.tag),
      });
      skippedUnits += prepared.to - token.lastIndex;
      token.lastIndex = prepared.to;
      literalEnd = prepared.to;
      preparedIndex++;
      reused++;
      continue;
    }
    if (close) {
      const frame = stack.pop();
      if (!frame || frame.tag !== tag)
        return reject(match.index, "unbalanced-close", { actual: tag, expected: frame?.tag ?? null });
      if (frame.region) {
        ranges.push({ from: frame.start, to: token.lastIndex });
        active = null;
      }
      continue;
    }
    const blocked =
      Boolean(stack.at(-1)?.blocked) || unsafe.has(tag) || (preparedUnits.length > 0 && !compatibleParent);
    const className = /\sclass="([^"]*)"/u.exec(text)?.[1] ?? "";
    const region =
      !active &&
      !blocked &&
      match.index >= unprovenEnd &&
      (tag === "pre" ||
        (tag === "section" && className.split(/\s+/u).includes("source-context")) ||
        ((tag === "div" || tag === "figure") && className.split(/\s+/u).includes("custom-block")));
    const frame = {
      tag,
      start: match.index,
      blocked,
      region,
      compatible: compatibleParent && containers.has(tag),
    };
    if (voidTags.has(tag) || (/\/\s*>$/u.test(text) && stack.some((f) => ["svg", "math"].includes(f.tag))))
      continue;
    stack.push(frame);
    if (region) active = frame;
    if (rawTextTags.has(tag)) {
      const ending = new RegExp("</" + tag + "\\s*>", "igu");
      ending.lastIndex = token.lastIndex;
      const end = ending.exec(source);
      if (!end) return reject(match.index, "unclosed-raw", { actual: tag });
      token.lastIndex = ending.lastIndex;
      literalEnd = token.lastIndex;
      stack.pop();
    }
  }
  if (preparedUnits.length && /<[!?/A-Za-z]/u.test(source.slice(literalEnd)))
    return reject(literalEnd, "noncanonical-literal-markup");
  onWork?.({
    pageBlockDiscoveryUnits: source.length - skippedUnits,
    pageBlockDiscoverySkippedUnits: skippedUnits,
    pageBlockPreparedUnits: preparedUnits.length,
    pageBlockPreparedReused: reused,
    pageBlockPreparedDeferred: preparedUnits.length - reused,
  });
  return stack.length ? reject(source.length, "unclosed-stack", { actual: stack.at(-1).tag }) : ranges;
}
