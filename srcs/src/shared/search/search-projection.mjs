import { normalizeSearchChunks, hashText } from "./search-core.mjs";

export const SEARCH_PROJECTION_VERSION = 11;
// Exact section context identity is independent of its current wire-table slot.
export const searchSectionIdentity = (section) =>
  JSON.stringify([section.slug, section.d, section.crumb, section.title]);
// v8 added section identity; v9 keeps visibility-hidden disclosures searchable
// as folded author text; v10 carries a compact page typo dictionary. Previously
// generated occurrences remain readable and prepare that dictionary on demand.
// v11 gives certified native owners/text occurrences contribution-local IDs.
export const hasSearchMetadata = (version) =>
  [3, 4, 5, 6, 7, 8, 9, 10, SEARCH_PROJECTION_VERSION].includes(version);

/** Capture disclosure causes before native search events flatten their DOM.
 * Unknown causes keep the authenticated controls: a closed outer Context can
 * reject a candidate even when an unnamed inner disclosure needs fallback. */
export function searchFoldDependencies(first, root, adapter) {
  const controls = [];
  let complete = true;
  for (let child = first, node = first.parentNode; node; child = node, node = node.parentNode) {
    const tag = adapter.tag(node),
      attr = (name) => adapter.attr(node, name),
      role = attr("data-symbol-role");
    if (
      role === "secondary" ||
      /visibility\s*:\s*(hidden|collapse)/i.test(attr("style") ?? "") ||
      ["hidden", "collapse"].includes(adapter.visibility?.(node))
    )
      complete = false;
    const body = attr("data-section-body") !== null,
      marked = attr("data-search-folded") !== null,
      summary = tag === "details" && adapter.tag(child) === "summary" && !body && !marked,
      fold = body || marked || (tag === "details" && !summary);
    // Match the exact owner-state reader: non-control hidden is an authored
    // exclusion, while details body hidden/open are both disclosure state.
    // A Context marker without the reader's fold markers keeps fallback too.
    if (
      (attr("hidden") !== null && !fold && !summary) ||
      (attr("data-context-body") !== null && !fold && !summary)
    )
      complete = false;
    if (tag === "details" || body || marked) {
      const name = attr("id") || attr("data-reader-section") || attr("data-section-body");
      if (name || node === root)
        controls.push({
          ...(name ? { name } : {}),
          tag,
          hidden: attr("hidden") !== null,
          ...(tag === "details" ? { open: attr("open") !== null } : {}),
          ...(summary ? { summary: true } : {}),
          ...(fold ? { foldHidden: true } : {}),
          ...(node === root ? { root: true } : {}),
        });
      else complete = false;
    }
    if (node === root) return { controls, complete };
  }
  return { controls, complete: false };
}

/** Optional additive seed metadata. Old seeds retain exact owner traversal. */
export function searchFoldProofValid(proof) {
  return (
    proof &&
    typeof proof.complete === "boolean" &&
    Array.isArray(proof.controls) &&
    Object.keys(proof).every((key) => ["controls", "complete"].includes(key)) &&
    proof.controls.every(
      (control) =>
        control &&
        /^[a-f0-9]{64}$/u.test(control.key) &&
        typeof control.hidden === "boolean" &&
        (control.open === undefined || typeof control.open === "boolean") &&
        (control.summary === undefined || control.summary === true) &&
        (control.foldHidden === undefined || control.foldHidden === true) &&
        Object.keys(control).every((key) => ["key", "hidden", "open", "summary", "foldHidden"].includes(key)),
    )
  );
}

export function searchFoldDependenciesValid(proof) {
  return (
    proof &&
    typeof proof.complete === "boolean" &&
    Array.isArray(proof.controls) &&
    Object.keys(proof).every((key) => ["controls", "complete"].includes(key)) &&
    proof.controls.every(
      (control) =>
        control &&
        typeof control.tag === "string" &&
        control.tag &&
        (control.root === true || (typeof control.name === "string" && control.name.length > 0)) &&
        (control.name === undefined || (typeof control.name === "string" && control.name.length > 0)) &&
        typeof control.hidden === "boolean" &&
        (control.open === undefined || typeof control.open === "boolean") &&
        (control.summary === undefined || control.summary === true) &&
        (control.foldHidden === undefined || control.foldHidden === true) &&
        (control.root === undefined || control.root === true) &&
        Object.keys(control).every((key) =>
          ["name", "tag", "root", "hidden", "open", "summary", "foldHidden"].includes(key),
        ),
    )
  );
}

export const BLOCK_TAGS = new Set(
  "address article aside blockquote details dialog dd div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup li main nav ol p pre section summary table tbody td th thead tr ul text".split(
    " ",
  ),
);
const IGNORED = new Set(
  "script style template noscript button input select textarea output defs title desc".split(" "),
);
/** The observer and projection must agree on non-author UI subtrees. */
export const SEARCH_IGNORED_SELECTOR = [...IGNORED, "[data-search-ignore]", "[data-search-copy]"].join(",");

/** Heading identity is independent of searchable heading text. The shared
 * adapter keeps summaries/symbols searchable without putting UI into paths.
 * Rich-heading placeholders carry the authored topic without materialization. */
export function searchHeadingText(node, adapter) {
  const classes = (n) => (adapter.attr(n, "class") ?? "").split(/\s+/u);
  const excluded = (n) =>
    IGNORED.has(adapter.tag(n)) ||
    ["data-search-ignore", "data-search-copy"].some((name) => adapter.attr(n, name) !== null);
  const find = (predicate) => {
    const pending = [node];
    while (pending.length) {
      const current = pending.pop();
      if (excluded(current)) continue;
      if (predicate(current)) return current;
      const children = Array.from(adapter.children(current));
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
    return null;
  };
  const textOf = (root) => {
    if (!root) return "";
    const text = [],
      pending = [root];
    while (pending.length) {
      const current = pending.pop();
      const value = adapter.text(current);
      if (value !== null) {
        text.push(value);
        continue;
      }
      if (excluded(current)) continue;
      const children = Array.from(adapter.children(current));
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
    return text.join("").replace(/\s+/gu, " ").trim();
  };
  if (classes(node).includes("structured-section")) {
    const topic =
      find((n) => classes(n).includes("section-topic")) ??
      find((n) => adapter.attr(n, "data-rich-heading-placeholder") !== null);
    if (topic) {
      const number =
        adapter.attr(node, "data-section-number") ??
        textOf(find((n) => classes(n).includes("section-number")));
      return [number, textOf(topic)].filter(Boolean).join(" · ");
    }
  }
  return textOf(node);
}

/** Shared traversal, with DOM and parse5 adapters. Null yields are scheduling
 * checkpoints, including large trees with no searchable text. The explicit
 * frames avoid a recursive generator allocation for every HTML node. */
export function* searchObservations(
  root,
  adapter,
  { parentFolded = false, parentVisible = true, onEnd } = {},
) {
  let chunks = [],
    refs = [],
    folded = parentFolded,
    visited = 0;
  const flush = () => {
    if (!chunks.length) return null;
    const normalized = adapter.normalize?.(chunks, refs) ?? normalizeSearchChunks(chunks);
    let segment = null;
    if (normalized.text) {
      segment = { kind: "text", normalized, folded, refs };
    }
    chunks = [];
    refs = [];
    return segment;
  };
  const frames = [{ node: root, parentFolded, parentVisible, stage: 0 }];
  while (frames.length) {
    const frame = frames.at(-1);
    if (frame.stage === 1) {
      if (frame.index === frame.children.length) {
        if (frame.block) {
          const segment = flush();
          if (segment) yield segment;
        }
        frames.pop();
      } else {
        const child = frame.children[frame.index++];
        const childFolded = frame.ownFolded || (frame.closed && adapter.tag(child) !== "summary");
        if (folded !== childFolded) {
          const segment = flush();
          if (segment) yield segment;
          folded = childFolded;
        }
        frames.push({
          node: child,
          parentFolded: childFolded,
          parentVisible: frame.visible,
          stage: 0,
        });
      }
      continue;
    }
    if (++visited % 128 === 0) yield null;
    const node = frame.node;
    // Only adapters with a certified closed block may substitute observations.
    // Global heading/duplicate placement remains in projectSearch below.
    const cached = adapter.observations?.(node, {
      parentFolded: frame.parentFolded,
      parentVisible: frame.parentVisible,
    });
    if (cached) {
      const segment = flush();
      if (segment) yield segment;
      if (adapter.checkpoint)
        yield {
          kind: "checkpoint",
          node,
          context: { parentFolded: frame.parentFolded, parentVisible: frame.parentVisible },
        };
      const accepted = adapter.acceptedContribution?.(node);
      if (accepted) {
        folded = accepted.folded;
        yield { kind: "accepted-contribution", node, product: accepted };
      } else {
        yield* cached.events;
        folded = cached.folded;
        yield { kind: "contribution-end", node, folded };
      }
      frames.pop();
      continue;
    }
    const text = adapter.text(node);
    if (text !== null) {
      if (frame.parentVisible) {
        chunks.push({ text });
        refs.push(node);
      }
      frames.pop();
      continue;
    }
    const tag = adapter.tag(node);
    if (!tag) {
      frames.pop();
      continue;
    }
    const attr = (name) => adapter.attr(node, name);
    if (attr("data-search-boundary") !== null) {
      const segment = flush();
      if (segment) yield segment;
    }
    if (IGNORED.has(tag) || attr("data-search-ignore") !== null || attr("data-search-copy") !== null) {
      frames.pop();
      continue;
    }
    const symbolRole = attr("data-symbol-role");
    const collapsible = attr("data-search-folded") !== null || symbolRole !== null;
    const hidden = attr("hidden") !== null;
    const style = attr("style") ?? "";
    const visibility =
      adapter.visibility?.(node) ?? /visibility\s*:\s*(hidden|collapse|visible)/i.exec(style)?.[1];
    const visibilityFolded = collapsible && ["hidden", "collapse"].includes(visibility);
    const visible = visibilityFolded
      ? frame.parentVisible
      : visibility
        ? visibility === "visible"
        : frame.parentVisible;
    if (
      (hidden && !collapsible) ||
      (/(?:display\s*:\s*none|content-visibility\s*:\s*hidden)/i.test(style) && !collapsible)
    ) {
      frames.pop();
      continue;
    }
    if (adapter.excluded?.(node, collapsible)) {
      frames.pop();
      continue;
    }
    const ownFolded =
      frame.parentFolded || (hidden && collapsible) || visibilityFolded || symbolRole === "secondary";
    // Content shards are presentation wrappers, not authored paragraph
    // boundaries. A code owner's canonical segment can span several shards.
    const block =
      (BLOCK_TAGS.has(tag) && attr("data-shard") === null) ||
      attr("data-search-boundary") !== null ||
      symbolRole !== null;
    if (block || folded !== ownFolded) {
      const segment = flush();
      if (segment) yield segment;
    }
    folded = ownFolded;
    const heading = /^h([1-6])$/.exec(tag);
    if (heading && attr("id")) {
      yield { kind: "heading", depth: Number(heading[1]), slug: attr("id"), title: adapter.heading(node) };
    }
    if (tag === "br" || tag === "hr") {
      chunks.push({ text: "", breakBefore: true });
      refs.push(null);
    }
    frame.stage = 1;
    frame.children = adapter.children(node);
    frame.index = 0;
    frame.ownFolded = ownFolded;
    frame.closed = tag === "details" && attr("open") === null;
    frame.visible = visible;
    frame.block = block;
  }
  const segment = flush();
  if (segment) yield segment;
  onEnd?.({ folded });
}

/** Placement consumes semantic observations. A local contribution may be reused
 * without traversing its Web view, but public heading and duplicate identities
 * are still derived by this single shared implementation. */
export function* projectSearch(root, adapter, context = {}) {
  let { slug = "", depth = 1, crumb = [], title = "" } = context;
  const headings = (context.headings ?? []).map((heading) => ({ ...heading })),
    duplicates = new Map();
  const accepted = new WeakMap();
  for (const event of searchObservations(
    root,
    { ...adapter, acceptedContribution: (node) => accepted.get(node) },
    context,
  )) {
    if (!event) {
      yield null;
      continue;
    }
    if (event.kind === "checkpoint") {
      const product = adapter.checkpoint(event.node, {
        ...event.context,
        slug,
        depth,
        crumb,
        title,
        headings: headings.map((heading) => ({ ...heading })),
      });
      if (product) accepted.set(event.node, product);
      continue;
    }
    if (event.kind === "accepted-contribution") {
      ({ slug, depth, crumb, title } = event.product.output);
      headings.splice(0, headings.length, ...event.product.output.headings);
      adapter.acceptContribution?.(event.node, event.product);
      continue;
    }
    if (event.kind === "contribution-end") {
      adapter.endContribution?.(
        event.node,
        { slug, depth, crumb, title, headings: headings.map((heading) => ({ ...heading })) },
        event.folded,
      );
      continue;
    }
    if (event.kind === "heading") {
      ({ slug, depth, title } = event);
      while (headings.length && headings.at(-1).depth >= depth) headings.pop();
      crumb = headings.map((heading) => heading.text);
      headings.push({ depth, text: title });
      continue;
    }
    const { normalized, folded, refs } = event;
    const identity = adapter.segmentIdentity?.(event);
    let id = identity;
    if (!id) {
      const hash = normalized.hash ?? hashText(normalized.text),
        ordinal = duplicates.get(hash) ?? 0;
      duplicates.set(hash, ordinal + 1);
      id = hash + "-" + ordinal;
    }
    yield {
      id,
      ...(identity ? { identity } : {}),
      txt: normalized.text,
      folded,
      slug,
      d: depth,
      crumb,
      title,
      refs,
      rawOffsets: normalized.rawOffsets,
    };
  }
}
