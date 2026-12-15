/** Shared page application for immutable static deliveries and local development. */
import { stagePageSearchDelta, resetPageSearchSeed } from "../../shared/search/page-search-delta.mjs";
import { placeShardContent, decodeShardPlacement } from "../../shared/wire/shard-placement.mjs";
import { expandArticleShell, parseInlineJson } from "../../shared/wire/inline-payload.mjs";
import { loadPayload } from "../resources/payloads";
import { payloadDirectoryFromMarker } from "../resources/payload-directory";
import { tocPayloadText, tocPayloadSource } from "../reader/outline/toc-payload";
import { stageTocMarkup, adoptTocRecords } from "../reader/outline/toc-records";
import { gunzipSync } from "fflate";
import { scrollDocumentBy } from "./document-scroll.ts";
import { expandPublishedArticle } from "./article-shell.ts";
import { showReleaseVersion } from "../release/release-version.ts";
// Hosts whose payload descriptors are generation-specific. Each consumer
// resolves the swapped descriptor against data-compiler-base.
const replaceable = [
  "reader-navigation",
  "airi-page-search",
  "reading-map-manifest",
  "reading-layout-seed",
  "reading-live-layout",
  "airi-code-palette",
  "airi-rich-headings",
  "airi-content-addresses",
  "airi-logical-document",
  "airi-logical-outline",
  "airi-payload-directory",
];
const nativeBootstrapSelector =
  'template[id^="reading-live-dom-"],template[id^="reading-live-tree-"],script[type="application/x-airi-minimap-tree"][id^="reading-live-tree-"]';
const refusal = (reason) => ({ applied: false, reason });
const attributes = (node) => [...node.attributes].map((a) => [a.name, a.value]);
const parse = (html) => new DOMParser().parseFromString(expandArticleShell(html), "text/html");
function logicalGenerationChanged(before, after) {
  if (
    before.querySelector("article[data-logical-window]") ||
    after.querySelector("article[data-logical-window]")
  )
    for (const id of ["airi-logical-document", "airi-logical-outline"])
      if (before.getElementById(id)?.textContent !== after.getElementById(id)?.textContent) return true;
  return false;
}
/** Decide the existing logical-generation refusal before fetching a complete
 * physical closure that a full navigation will not consume. */
export function pageDeliveryRequiresReload(beforeHtml, afterHtml) {
  return logicalGenerationChanged(parse(beforeHtml), parse(afterHtml));
}
// AppShell prints the source digest prefix in one boot line. It changes with
// every edit and is replaced like the source-digest meta, not compared.
const digestLine = (doc) =>
  [...doc.querySelectorAll("code.boot-output-line")].find((node) => node.textContent.startsWith("sha256 "));
const whitespace = (node) => node.nodeType === Node.TEXT_NODE && !node.textContent.trim();
// Retained roots keep reader-owned geometry, their already resolved file and
// a mounted rich-heading decoration.
const retainedAttributes = new Set(["style", "data-shard-file", "data-rich-heading-ready"]);
const SECTION = "section.reader-section";
const isSection = (node) => node.matches(SECTION);
const sectionIds = (doc) =>
  new Set([...doc.querySelectorAll(`article.content ${SECTION}`)].map((node) => node.dataset.readerSection));
/** Leaf units are shards, resident paragraphs and headings. A reader section
 * present in both generations is a transparent unit: it keeps its place and
 * its own units are aligned inside it. A section present in only one
 * generation is inserted or removed whole. */
function units(doc, kept) {
  const article = doc.querySelector("article.content");
  if (!article) return null;
  return [
    ...article.querySelectorAll(
      `[data-shard],p[data-search-owner][id],h1[id],h2[id],h3[id],h4[id],h5[id],h6[id],${SECTION}`,
    ),
  ].filter((node) => {
    if (node.parentElement.closest("[data-shard],.custom-block,.source-context,pre")) return false;
    for (let owner = node.parentElement.closest(SECTION); owner; owner = owner.parentElement.closest(SECTION))
      if (!kept.has(owner.dataset.readerSection)) return false;
    return true;
  });
}
/** Consecutive sibling units separated only by whitespace form one run. Units
 * may be inserted, removed, moved or edited inside a run; every resident node
 * around the runs is still compared exactly. A run continues past the nested
 * runs of a retained section. */
function runs(rows) {
  const out = [],
    byLast = new Map();
  for (const node of rows) {
    let previous = node.previousSibling;
    while (previous && whitespace(previous)) previous = previous.previousSibling;
    const run = previous && byLast.get(previous);
    if (run) {
      byLast.delete(previous);
      run.push(node);
      byLast.set(node, run);
    } else {
      out.push([node]);
      byLast.set(node, out.at(-1));
    }
  }
  return out;
}
function skeleton(doc, groups, sourceMeta, kept) {
  // Unit ids are positional, so a run marker carries no identity. Retained
  // sections follow the marker in order; their contents stay compared.
  for (const group of groups) {
    const marker = doc.createElement("div"),
      last = group.at(-1),
      span = [];
    marker.dataset.compilerRun = "";
    group[0].before(marker);
    for (let node = group[0]; node; node = node === last ? null : node.nextSibling) span.push(node);
    const retained = span.filter(
      (node) =>
        node.nodeType === Node.ELEMENT_NODE && isSection(node) && kept.has(node.dataset.readerSection),
    );
    for (const node of span) node.remove();
    marker.after(...retained);
    // Whitespace beside a run depends on which unit ends it, not on structure.
    while (marker.previousSibling && whitespace(marker.previousSibling)) marker.previousSibling.remove();
    const end = retained.at(-1) ?? marker;
    while (end.nextSibling && whitespace(end.nextSibling)) end.nextSibling.remove();
  }
  for (const id of replaceable) doc.getElementById(id)?.replaceChildren();
  for (const node of doc.querySelectorAll(nativeBootstrapSelector)) node.remove();
  // Payload descriptors are generation-specific; their host elements retain
  // the same role and identity.
  for (const id of replaceable) {
    const node = doc.getElementById(id);
    if (!node) continue;
    for (const attr of [...node.attributes])
      if (attr.name !== "id" && attr.name !== "type") node.removeAttribute(attr.name);
  }
  // The TOC sidecar is named by digest; its host keeps its place and role.
  const toc = doc.querySelector('nav[data-toc-payload="1"]');
  toc?.removeAttribute("data-shard-file");
  toc?.removeAttribute("data-shard-digest");
  toc?.removeAttribute("data-toc-resource");
  // The depth range spans the outline's heading levels.
  for (const name of ["min", "max", "value"]) doc.getElementById("toc-depth")?.removeAttribute(name);
  doc.getElementById("toc-depth-value")?.replaceChildren();
  doc.documentElement.removeAttribute("data-page-version");
  // The head already consumed this one-shot HTTP hint on initial navigation.
  doc.documentElement.removeAttribute("data-search-preload");
  doc.documentElement.removeAttribute("data-article-preload");
  const line = digestLine(doc);
  if (line) line.textContent = "sha256 ";
  for (const meta of doc.querySelectorAll("meta"))
    if (meta.name === "compiler-dev-generation" || (sourceMeta && meta.name === sourceMeta))
      meta.content = "";
  return doc.documentElement.outerHTML;
}
// The TOC, scrollspy, rich headings and fold controls bind a heading set. A
// changed outline is committed with the patch so each of them rebinds.
const outline = (doc) =>
  JSON.stringify([
    [
      ...(doc
        .querySelector("article.content")
        ?.querySelectorAll("h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]") ?? []),
    ].map((node) => [node.tagName, node.id, node.textContent]),
    doc.querySelector('nav[data-toc-payload="1"]')?.dataset.shardDigest ?? null,
    doc.getElementById("airi-rich-headings")?.dataset.shardDigest ?? null,
    doc.getElementById("reader-navigation")?.textContent ?? null,
  ]);
// A shard digest names its compiled bytes; a resident paragraph or heading is
// its markup; a retained section is its number.
const key = (node, kept) =>
  node.hasAttribute("data-shard")
    ? "S" + (node.dataset.shardDigest ?? node.outerHTML)
    : isSection(node)
      ? kept.has(node.dataset.readerSection)
        ? "K" + node.dataset.readerSection
        : "N" + node.outerHTML
      : node.tagName + node.innerHTML;
// Sections carry no id; their number is unique on the page.
const lookup = (node) =>
  isSection(node)
    ? document.querySelector(
        `article.content ${SECTION}[data-reader-section="${CSS.escape(node.dataset.readerSection)}"]`,
      )
    : document.getElementById(node.id);
const shape = (node) => node.tagName + (node.hasAttribute("data-shard") ? "S" : "P");
/** Map every new unit of a run to the old unit it continues, or -1. Common
 * ends and equal keys (moves, repeated excerpts) retain the old root. Edited
 * leftovers of equal count are replaced in place; otherwise they are removed
 * and inserted. */
function align(a, b, kept) {
  const ka = a.map((node) => key(node, kept)),
    kb = b.map((node) => key(node, kept));
  let head = 0,
    tail = 0;
  while (head < a.length && head < b.length && ka[head] === kb[head]) head++;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    ka[a.length - 1 - tail] === kb[b.length - 1 - tail]
  )
    tail++;
  const from = b.map((_, j) => (j < head ? j : j >= b.length - tail ? j - b.length + a.length : -1));
  const free = new Map();
  for (let i = head; i < a.length - tail; i++) free.set(ka[i], [...(free.get(ka[i]) ?? []), i]);
  for (let j = head; j < b.length - tail; j++) {
    const i = free.get(kb[j])?.shift();
    if (i !== undefined) from[j] = i;
  }
  const used = new Set(from),
    leftOld = [],
    leftNew = [];
  for (let i = head; i < a.length - tail; i++) if (!used.has(i)) leftOld.push(i);
  for (let j = head; j < b.length - tail; j++) if (from[j] < 0) leftNew.push(j);
  if (leftOld.length === leftNew.length)
    leftNew.forEach((j, n) => {
      if (shape(a[leftOld[n]]) === shape(b[j])) from[j] = leftOld[n];
    });
  return { from, same: (j) => from[j] >= 0 && ka[from[j]] === kb[j] };
}
const idOf = (text) => / id="([^"]+)"/u.exec(text)?.[1];
/** A retained materialized shard whose search owners were renumbered by an
 * edit elsewhere. Returns live renames, or null when the placement differs in
 * anything but owner ids. */
function renames(live, a, b) {
  const pa = decodeShardPlacement(a.dataset.shardPlacement),
    pb = decodeShardPlacement(b.dataset.shardPlacement);
  if (pa.length !== pb.length) return null;
  const out = [];
  for (let i = 0; i < pa.length; i++) {
    const from = idOf(pa[i][1]),
      to = idOf(pb[i][1]);
    if (pa[i][0] !== pb[i][0] || !from || !to || pa[i][1].replace(from, to) !== pb[i][1]) return null;
    if (from === to) continue;
    const element = live.querySelector(`[id="${CSS.escape(from)}"]`);
    if (!element) return null;
    out.push([element, to]);
  }
  return out;
}
async function payload(node, url, signal) {
  const bytes = await loadPayload(
    new URL(node.dataset.shardFile, url).href,
    node.dataset.shardDigest,
    signal ?? new AbortController().signal,
  );
  const html = new TextDecoder().decode(gunzipSync(bytes));
  return placeShardContent(html, node.dataset.shardPlacement);
}
const busy = (roots) => {
  const active = document.activeElement,
    selection = getSelection();
  if (
    document.querySelector(
      ".monaco-menu-container,.context-view .monaco-menu,.monaco-editor .peekview-widget",
    )
  )
    return true;
  return roots.some(
    (root) =>
      root.contains(active) ||
      (!selection?.isCollapsed &&
        (root.contains(selection.anchorNode) || root.contains(selection.focusNode))) ||
      root.querySelector("input:focus,textarea:focus,[contenteditable=true]:focus"),
  );
};
/** Stage every byte before a synchronous swap. Unchanged roots are never
 * replaced; roots that only moved or were renumbered are retained. Unknown
 * topology and active reader interactions retain the old generation and
 * require an explicit page transition. */
export async function applyPageDelivery({
  beforeHtml,
  afterHtml,
  sourceMetaName,
  url,
  from,
  to,
  isCurrent = () => true,
  signal,
}) {
  const [oldPage, newPage] = await Promise.all([
    expandPublishedArticle(beforeHtml, url, signal),
    expandPublishedArticle(afterHtml, url, signal),
  ]);
  const before = parse(oldPage),
    after = parse(newPage);
  // The resident-shell patcher cannot adopt a logical reader's directory and
  // geometry transaction. Keep its complete old generation until the host's
  // ordinary page transition restores the logical reading position.
  if (logicalGenerationChanged(before, after)) return refusal("logical-generation");
  const kept = sectionIds(before),
    present = sectionIds(after);
  for (const id of kept) if (!present.has(id)) kept.delete(id);
  const oldRows = units(before, kept),
    newRows = units(after, kept);
  if (!oldRows || !newRows) return refusal("structure");
  const outlineChanged = outline(before) !== outline(after);
  const tocBefore = before.querySelector('nav[data-toc-payload="1"]'),
    tocAfter = after.querySelector('nav[data-toc-payload="1"]');
  const toc =
    tocBefore && tocAfter && tocBefore.dataset.shardDigest !== tocAfter.dataset.shardDigest
      ? {
          from: tocBefore.dataset.shardDigest,
          file: tocAfter.dataset.shardFile,
          resource: tocAfter.dataset.tocResource,
          source: tocPayloadSource(tocAfter, url),
        }
      : null;
  const oldGroups = runs(oldRows),
    newGroups = runs(newRows);
  if (oldGroups.length !== newGroups.length) return refusal("structure");
  const sourceMeta =
    sourceMetaName ?? document.querySelector('meta[name="compiler-dev-source-meta"]')?.content;
  // A retained section is aligned by number; its contents are their own runs.
  const copy = (groups) =>
    groups.map((group) =>
      group.map((node) => node.cloneNode(!(isSection(node) && kept.has(node.dataset.readerSection)))),
    );
  const oldRuns = copy(oldGroups),
    newRuns = copy(newGroups);
  if (skeleton(before, oldGroups, sourceMeta, kept) !== skeleton(after, newGroups, sourceMeta, kept))
    return refusal("structure-or-resources");
  const changes = [],
    inserted = [],
    updated = [],
    removed = [],
    orders = [];
  for (let r = 0; r < oldRuns.length; r++) {
    const a = oldRuns[r],
      b = newRuns[r],
      live = [];
    for (const node of a) {
      const element = lookup(node);
      if (!element || element.tagName !== node.tagName) return refusal("lost-owner");
      if (isSection(node)) {
        live.push(element);
        continue;
      }
      if (
        node.hasAttribute("data-shard")
          ? element.dataset.shardDigest !== node.dataset.shardDigest ||
            element.dataset.shardPlacement !== node.dataset.shardPlacement
          : node.hasAttribute("data-rich-heading")
            ? // A mounted rich heading carries its decoration, not the placeholder.
              element.dataset.richHeading !== node.dataset.richHeading
            : element.textContent !== node.textContent
      )
        return refusal("changed-baseline");
      live.push(element);
    }
    const { from: origin, same } = align(a, b, kept),
      order = [];
    for (let j = 0; j < b.length; j++) {
      const next = b[j],
        i = origin[j];
      if (i < 0) {
        const element = document.importNode(next, false);
        inserted.push({
          live: element,
          b: next,
          html: next.hasAttribute("data-shard") ? null : next.innerHTML,
        });
        order.push(element);
        continue;
      }
      const element = live[i];
      if (!same(j))
        changes.push({
          live: element,
          b: next,
          html: next.hasAttribute("data-shard") ? null : next.innerHTML,
          materialized: Boolean(element.childNodes.length),
        });
      else if (a[i].cloneNode(false).outerHTML !== next.cloneNode(false).outerHTML) {
        const moved =
          a[i].hasAttribute("data-shard") && element.childNodes.length ? renames(element, a[i], next) : [];
        if (moved) updated.push({ live: element, a: a[i], b: next, moved });
        else
          changes.push({
            live: element,
            b: next,
            html: next.hasAttribute("data-shard") ? null : next.innerHTML,
            materialized: true,
          });
      }
      order.push(element);
    }
    const continued = new Set(origin);
    for (let i = 0; i < a.length; i++) if (!continued.has(i)) removed.push(live[i]);
    orders.push({ parent: live[0].parentNode, start: live[0].previousSibling, order });
  }
  if (!isCurrent() || signal?.aborted) return refusal("superseded");
  const roots = changes.map((c) => c.live);
  const touched = [...roots, ...removed];
  // The hydrated TOC keeps the digest it was built from. A focused TOC link
  // follows its replacement; a selection inside the TOC is reader-owned.
  const tocLive = toc && document.querySelector(`nav[data-shard-digest="${CSS.escape(toc.from)}"]`);
  if (toc && !tocLive) return refusal("toc-boundary");
  const tocBusy = () => {
    const selection = getSelection();
    return Boolean(
      tocLive &&
      !selection?.isCollapsed &&
      (tocLive.contains(selection.anchorNode) || tocLive.contains(selection.focusNode)),
    );
  };
  if (busy(touched) || tocBusy()) return refusal("active-reader");
  await Promise.all([
    ...[...changes.filter((c) => c.materialized), ...inserted]
      .filter((change) => change.b.hasAttribute("data-shard"))
      .map(async (change) => {
        change.html = await payload(change.b, url, signal);
      }),
    toc &&
      loadPayload(
        toc.source.url,
        toc.source.digest,
        signal ?? new AbortController().signal,
        toc.source.physical
          ? null
          : payloadDirectoryFromMarker(after.getElementById("airi-payload-directory"), url),
      ).then(async (bytes) => {
        toc.stage = tocAfter;
        toc.stage.dataset.compilerBase = url;
        await stageTocMarkup(toc.stage, await tocPayloadText(bytes), {
          base: url,
          sections: parseInlineJson(after.getElementById("reader-navigation")?.textContent ?? "{}").sections,
          directory: payloadDirectoryFromMarker(after.getElementById("airi-payload-directory"), url),
          signal,
        });
      }),
  ]);
  if (!isCurrent() || signal?.aborted) return refusal("superseded");
  if (busy(touched) || tocBusy()) return refusal("active-reader");
  // Headings carry fold controls and scrollspy targets; any replaced, inserted,
  // removed or renumbered heading asks heading consumers to rebind.
  const heading = (node) => /^H[1-6]$/u.test(node.tagName);
  const outlineTouched =
    outlineChanged ||
    Boolean(toc) ||
    [...changes, ...inserted, ...updated].some((c) => heading(c.b) || isSection(c.b)) ||
    removed.some((node) => heading(node) || isSection(node));
  const detail = {
    from,
    to,
    roots: [...roots, ...inserted.map((c) => c.live)],
    removed,
    updated: updated.map((u) => u.live),
    outline: outlineTouched,
    preparedDelivery: Boolean(after.getElementById("reading-live-layout")),
  };
  if (!dispatchEvent(new CustomEvent("compiler:before-patch", { cancelable: true, detail })))
    return refusal("reader-veto");
  // Inert staging cannot execute scripts. Keep the exact old nodes until all
  // parsing and resource checks have completed.
  stageFragments([...changes, ...inserted], url);
  const original = parse(oldPage),
    updatedPage = parse(newPage),
    metadata = [];
  for (const id of replaceable) {
    const a = original.getElementById(id),
      b = updatedPage.getElementById(id),
      live = document.getElementById(id);
    if (Boolean(a) !== Boolean(b) || Boolean(a) !== Boolean(live)) return refusal("metadata-boundary");
    if (b) {
      const copy = b.cloneNode(true);
      for (const name of ["data-seed-file", "data-file"])
        if (copy.hasAttribute(name)) copy.setAttribute(name, new URL(copy.getAttribute(name), url).href);
      // Reading-map manifests contain relative tile URLs. Use the page URL as
      // the explicit base without rewriting arbitrary author JSON.
      copy.dataset.compilerBase = url;
      metadata.push({ live, copy });
    }
  }
  return commitDevelopmentPatch({
    touched,
    changes,
    inserted,
    removed,
    updated,
    orders,
    metadata,
    toc,
    tocLive,
    detail,
    original,
    updatedPage,
    sourceMeta,
    to,
    afterHtml,
    url,
    nativeTemplates: [...updatedPage.querySelectorAll(nativeBootstrapSelector)].map((node) =>
      node.cloneNode(true),
    ),
  });
}

function commitDevelopmentPatch({
  touched,
  changes,
  inserted = [],
  removed = [],
  updated = [],
  orders = [],
  metadata = [],
  toc,
  tocLive,
  detail,
  original,
  updatedPage,
  sourceMeta,
  to,
  afterHtml,
  url,
  sourceDigest,
  preserved = [],
  depthRange,
  nativeTemplates,
}) {
  const contentRect = document.querySelector("article.content")?.getBoundingClientRect();
  const candidates = contentRect
    ? [64, 160, 320, innerHeight / 2].flatMap((y) =>
        document.elementsFromPoint(contentRect.left + contentRect.width / 2, y),
      )
    : [];
  const anchor = candidates
      .map((node) => node.closest("[data-shard],article.content p[id],article.content h2[id]"))
      .find(
        (node) =>
          node && !touched.some((root) => root.contains(node)) && node.getBoundingClientRect().bottom >= 0,
      ),
    top = anchor?.getBoundingClientRect().top;
  // Move continuing occurrences out of retiring containers before eviction
  // listeners release editors and other subtree-owned resources.
  for (const node of preserved) node.remove();
  for (const live of touched)
    live
      .closest("#content-wrap")
      ?.dispatchEvent(new CustomEvent("airi:content-evicting", { detail: { root: live } }));
  for (const live of removed) live.remove();
  for (const { live, b, fragment } of changes) {
    for (const a of [...live.attributes]) live.removeAttribute(a.name);
    for (const [name, value] of attributes(b)) live.setAttribute(name, value);
    if (b.hasAttribute("data-shard-file")) live.dataset.shardFile = new URL(b.dataset.shardFile, url).href;
    if (detail.unitNative) live.dataset.compilerGeometryStale = to;
    if (fragment) {
      live.replaceChildren(fragment);
      if (b.hasAttribute("data-shard")) live.style.minHeight = "0";
    } else live.replaceChildren();
  }
  for (const { live, b, fragment } of inserted) {
    if (b.hasAttribute("data-shard-file")) live.dataset.shardFile = new URL(b.dataset.shardFile, url).href;
    live.replaceChildren(fragment);
    if (b.hasAttribute("data-shard")) live.style.minHeight = "0";
  }
  // Every rename target was located before any id changed.
  for (const { live, a, b, moved } of updated) {
    for (const attr of [...a.attributes])
      if (!retainedAttributes.has(attr.name) && !b.hasAttribute(attr.name)) live.removeAttribute(attr.name);
    for (const [name, value] of attributes(b))
      if (
        !retainedAttributes.has(name) &&
        a.getAttribute(name) !== value &&
        live.getAttribute(name) !== value
      )
        live.setAttribute(name, value);
    for (const [element, id] of moved) element.id = id;
  }
  // Only out-of-place roots move; retained neighbours keep their DOM position.
  for (const { parent, start, order, nodes } of orders) {
    if (nodes) {
      let cursor = parent.firstChild;
      for (const node of nodes) {
        if (node === cursor) cursor = cursor.nextSibling;
        else parent.insertBefore(node, cursor);
      }
      const wanted = new Set(nodes);
      for (const node of [...parent.childNodes]) if (!wanted.has(node)) node.remove();
      continue;
    }
    let previous = null;
    for (const element of order) {
      const expected = previous
        ? previous.nextElementSibling
        : start
          ? start.nextElementSibling
          : parent.firstElementChild;
      if (expected !== element) {
        if (previous) previous.after(element);
        else if (start) start.after(element);
        else parent.prepend(element);
      }
      previous = element;
    }
  }
  for (const { live, copy } of metadata) {
    if (live.id === "airi-page-search") resetPageSearchSeed(live);
    for (const a of [...live.attributes]) live.removeAttribute(a.name);
    for (const [name, value] of attributes(copy)) live.setAttribute(name, value);
    live.replaceChildren(...copy.childNodes);
  }
  if (nativeTemplates) {
    for (const node of document.querySelectorAll(nativeBootstrapSelector)) node.remove();
    document.body.append(...nativeTemplates);
  }
  if (toc) {
    const focused = tocLive.contains(document.activeElement)
      ? document.activeElement.getAttribute("href")
      : null;
    tocLive.dataset.shardFile = toc.file;
    tocLive.dataset.shardDigest = toc.source.digest;
    if (toc.resource === undefined) delete tocLive.dataset.tocResource;
    else tocLive.dataset.tocResource = toc.resource;
    tocLive.dataset.compilerBase = url;
    adoptTocRecords(toc.stage, tocLive, focused);
  }
  document.documentElement.dataset.pageVersion =
    updatedPage?.documentElement.dataset.pageVersion || sourceDigest || to;
  void showReleaseVersion(true);
  for (const meta of updatedPage?.querySelectorAll("meta") ?? [])
    if (sourceMeta && meta.name === sourceMeta)
      [...document.querySelectorAll("meta")]
        .find((m) => m.name === sourceMeta)
        ?.setAttribute("content", meta.content);
  const line = digestLine(document),
    nextLine = updatedPage && digestLine(updatedPage);
  if (line && nextLine) line.textContent = nextLine.textContent;
  else if (line && sourceDigest) line.textContent = "sha256 " + sourceDigest.slice(0, 12);
  if (!updatedPage && sourceMeta && sourceDigest)
    document
      .querySelector('meta[name="' + CSS.escape(sourceMeta) + '"]')
      ?.setAttribute("content", sourceDigest);
  const generationMeta = document.querySelector('meta[name="compiler-dev-generation"]');
  if (generationMeta) generationMeta.content = to;
  for (const live of detail.roots)
    live
      .closest("#content-wrap")
      ?.dispatchEvent(new CustomEvent("airi:content-materialized", { detail: { root: live } }));
  detail.commitConsumers?.();
  dispatchEvent(new CustomEvent("compiler:patch-committed", { detail }));
  // A reader at the deepest level keeps seeing every level; any other choice
  // is clamped to the new range. The control's own input handler persists it.
  const depth = document.getElementById("toc-depth"),
    depthBefore = original?.getElementById("toc-depth"),
    depthAfter = updatedPage?.getElementById("toc-depth");
  if (depth && ((depthBefore && depthAfter) || depthRange)) {
    const min = depthRange?.min ?? Number(depthAfter.getAttribute("min")),
      max = depthRange?.max ?? Number(depthAfter.getAttribute("max")),
      wasMax = Number(depth.value) >= Number(depthBefore?.getAttribute("max") ?? depth.max);
    if (depth.min !== String(min) || depth.max !== String(max)) {
      depth.min = String(min);
      depth.max = String(max);
      depth.value = String(wasMax ? max : Math.min(max, Math.max(min, Number(depth.value))));
      depth.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  if (anchor && top !== undefined) scrollDocumentBy(anchor.getBoundingClientRect().top - top);
  return {
    applied: true,
    changed: changes.length,
    inserted: inserted.length,
    removed: removed.length,
    renumbered: updated.length,
    outline: detail.outline,
    html: afterHtml,
  };
}
/** Consume a compiler-certified closed-unit delta. Full-page compatibility and
 * native deltas share the same synchronous commit and reader lifecycle. */
export async function applyDevelopmentUnits({ patch, isCurrent = () => true, signal }) {
  if (document.querySelector("article[data-logical-window]")) return refusal("logical-generation");
  if (
    patch?.version !== 1 ||
    patch.status !== "unit-changes-ready" ||
    patch.scope !== "body-and-page-search" ||
    patch.eligible !== true ||
    !Array.isArray(patch.changes) ||
    patch.changes.length > 64 ||
    !/^[a-f0-9]{64}$/u.test(patch.sourceDigest ?? "")
  )
    return refusal("unit-contract");
  const { from, to } = patch,
    url = new URL(patch.url, location.href).href;
  const current = () =>
    isCurrent() &&
    !signal?.aborted &&
    document.querySelector('meta[name="compiler-dev-generation"]')?.content === from;
  if (!current()) return refusal("superseded");
  if (patch.structure) return applyStructuralUnits({ patch, url, current, signal });
  const changes = [],
    seen = new Set(),
    article = document.querySelector("article.content");
  for (const row of patch.changes) {
    const old = parse("<article>" + row.beforeHtml + "</article>").querySelector("article");
    const next = parse("<article>" + row.html + "</article>").querySelector("article");
    if (!old || !next || old.children.length !== next.children.length) return refusal("unit-topology");
    if (
      [...old.childNodes, ...next.childNodes].some(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
      )
    )
      return refusal("unit-text-boundary");
    for (let i = 0; i < old.children.length; i++) {
      const a = old.children[i],
        b = next.children[i],
        live = a.id && document.getElementById(a.id);
      if (
        !a.id ||
        a.id !== b.id ||
        a.tagName !== b.tagName ||
        !live ||
        !article?.contains(live) ||
        live.tagName !== a.tagName ||
        seen.has(live) ||
        [...seen].some((node) => node.contains(live) || live.contains(node))
      )
        return refusal("unit-owner");
      if (
        a.hasAttribute("data-shard")
          ? live.dataset.shardDigest !== a.dataset.shardDigest ||
            live.dataset.shardPlacement !== a.dataset.shardPlacement
          : live.textContent !== a.textContent
      )
        return refusal("changed-baseline");
      seen.add(live);
      changes.push({
        live,
        b,
        html: b.hasAttribute("data-shard") ? null : b.innerHTML,
        materialized: Boolean(live.childNodes.length),
      });
    }
  }
  const touched = changes.map((change) => change.live);
  if (busy(touched)) return refusal("active-reader");
  await Promise.all(
    changes
      .filter((change) => change.materialized && change.b.hasAttribute("data-shard"))
      .map(async (change) => {
        change.html = await payload(change.b, url, signal);
      }),
  );
  if (!current() || busy(touched)) return refusal("superseded-or-active");
  stageFragments(changes, url);
  const seed = document.getElementById("airi-page-search");
  if (!seed) return refusal("search-boundary");
  const search = stagePageSearchDelta(seed, patch.search, patch.sections);
  const metadata = [],
    palette = parse(patch.paletteHtml ?? "").getElementById("airi-code-palette"),
    livePalette = document.getElementById("airi-code-palette");
  if (Boolean(palette) !== Boolean(livePalette)) return refusal("palette-boundary");
  if (palette) metadata.push({ live: livePalette, copy: palette });
  const consumers = new Map();
  dispatchEvent(
    new CustomEvent("compiler:prepare-unit-patch", {
      detail: {
        from,
        to,
        roots: touched,
        paletteChanged: palette?.textContent !== livePalette?.textContent,
        accept: (name, transaction) => {
          if (consumers.has(name)) throw Error("duplicate patch consumer");
          consumers.set(name, transaction);
        },
      },
    }),
  );
  if (document.getElementById("reading-map-manifest") && !consumers.has("reading-map"))
    return refusal("reading-boundary");
  const valid = () => search.valid() && [...consumers.values()].every((value) => value.valid());
  if (!current() || !valid()) return refusal("consumer-superseded");
  const detail = {
    from,
    to,
    roots: touched,
    removed: [],
    updated: [],
    outline: false,
    unitNative: true,
    commitConsumers: () => {
      search.commit();
      for (const value of consumers.values()) value.commit();
    },
  };
  if (!dispatchEvent(new CustomEvent("compiler:before-patch", { cancelable: true, detail })))
    return refusal("reader-veto");
  if (!current() || !valid() || busy(touched)) return refusal("superseded-or-active");
  return commitDevelopmentPatch({
    touched,
    changes,
    metadata,
    detail,
    to,
    url,
    sourceDigest: patch.sourceDigest,
    sourceMeta: document.querySelector('meta[name="compiler-dev-source-meta"]')?.content,
  });
}

/** Structural deltas use the same generation/consumer transaction and commit
 * as replacements. Compiler occurrence IDs are transport metadata, never
 * public anchors or attributes in the static output. */
async function applyStructuralUnits({ patch, url, current, signal }) {
  const { structure, from, to } = patch,
    where = structure.selector;
  const old = parse(structure.beforeHtml).body.firstElementChild,
    next = parse(structure.html).body.firstElementChild;
  const live = where?.article
    ? document.querySelector("article.content")
    : where?.id
      ? document.getElementById(where.id)
      : where?.section
        ? document.querySelector(`${SECTION}[data-reader-section="${CSS.escape(where.section)}"]`)
        : null;
  if (!old || !next || !live || old.tagName !== live.tagName || old.tagName !== next.tagName)
    return refusal("structural-owner");
  const changes = [],
    inserted = [],
    updated = [],
    removed = [],
    orders = [],
    continued = new Set(),
    used = new Set(),
    oldKeys = new Map(),
    nextKeys = new Map(),
    oldByKey = new Map(),
    liveNodes = new WeakMap(),
    reservations = new Map();
  for (const row of structure.beforeOccurrences ?? []) oldKeys.set(row.id, row.occurrence);
  for (const row of structure.occurrences ?? []) nextKeys.set(row.id, row.occurrence);
  const atomic = (node) =>
    node.hasAttribute("data-shard") ||
    node.matches("p[data-search-owner],h1,h2,h3,h4,h5,h6,.custom-block,.source-context,pre") ||
    [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent.trim());
  const kept = new Set();
  const mapLive = (model, actual) => {
    liveNodes.set(model, actual);
    const identity = oldKeys.get(model.id);
    if (identity) oldByKey.set(identity, model);
    if (atomic(model)) return;
    for (let i = 0; i < model.children.length; i++) {
      const child = model.children[i];
      const found = child.id
        ? document.getElementById(child.id)
        : isSection(child)
          ? lookup(child)
          : actual.children[i];
      if (found && actual.contains(found)) mapLive(child, found);
    }
  };
  mapLive(old, live);
  for (const node of [next, ...next.querySelectorAll("[id]")]) {
    const original = oldByKey.get(nextKeys.get(node.id));
    if (original) reservations.set(original, node);
  }
  let failed;
  const verify = (a, element) => {
    if (!element || element.tagName !== a.tagName) {
      failed = "lost-owner";
      return false;
    }
    if (
      a.hasAttribute("data-shard")
        ? element.dataset.shardDigest !== a.dataset.shardDigest ||
          element.dataset.shardPlacement !== a.dataset.shardPlacement
        : atomic(a) && !element.hasAttribute("data-rich-heading") && element.textContent !== a.textContent
    ) {
      failed = "changed-baseline";
      return false;
    }
    return true;
  };
  const stage = (a, b, element) => {
    if (a && !verify(a, element)) return;
    if (a) {
      used.add(a);
      continued.add(element);
    }
    if (!a) {
      element = document.importNode(b, false);
      inserted.push({
        live: element,
        b,
        html: atomic(b) ? (b.hasAttribute("data-shard") ? null : b.innerHTML) : "",
      });
    }
    if (atomic(b)) {
      if (a) {
        if (key(a, kept) === key(b, kept)) {
          const moved =
            a.hasAttribute("data-shard") && element.childNodes.length ? renames(element, a, b) : [];
          if (moved) {
            if (a.cloneNode(false).outerHTML !== b.cloneNode(false).outerHTML)
              updated.push({ live: element, a, b, moved });
          } else changes.push({ live: element, b, html: null, materialized: true });
        } else
          changes.push({
            live: element,
            b,
            html: b.hasAttribute("data-shard") ? null : b.innerHTML,
            materialized: Boolean(element.childNodes.length),
          });
      }
      return element;
    }
    if (a && a.cloneNode(false).outerHTML !== b.cloneNode(false).outerHTML)
      updated.push({ live: element, a, b, moved: [] });
    const left = a ? [...a.children] : [],
      right = [...b.children],
      alignment = align(left, right, kept).from;
    const nodes = [];
    for (const child of b.childNodes) {
      if (child.nodeType !== Node.ELEMENT_NODE) {
        nodes.push(document.importNode(child, true));
        continue;
      }
      const j = right.indexOf(child),
        identity = nextKeys.get(child.id);
      let origin = identity && oldByKey.get(identity);
      if (!origin) origin = left[alignment[j]];
      if (origin?.tagName !== child.tagName) origin = null;
      if (origin && (used.has(origin) || (reservations.has(origin) && reservations.get(origin) !== child)))
        origin = null;
      const actual = stage(origin, child, origin && liveNodes.get(origin));
      if (actual) nodes.push(actual);
    }
    orders.push({ parent: element, nodes });
    return element;
  };
  stage(old, next, live);
  if (failed) return refusal(failed);
  const retire = (node) => {
    if (!used.has(node)) {
      const actual = liveNodes.get(node);
      if (actual) removed.push(actual);
      return;
    }
    if (!atomic(node)) for (const child of node.children) retire(child);
  };
  retire(old);
  const preserved = [...continued].filter((node) =>
    removed.some((parent) => parent !== node && parent.contains(node)),
  );
  const touched = [...changes.map((row) => row.live), ...removed];
  if (busy(touched.filter((node) => !preserved.some((kept) => kept === node))))
    return refusal("active-reader");
  await Promise.all(
    [...changes.filter((row) => row.materialized), ...inserted]
      .filter((row) => row.b.hasAttribute("data-shard"))
      .map(async (row) => {
        row.html = await payload(row.b, url, signal);
      }),
  );
  if (!current()) return refusal("superseded");
  stageFragments([...changes, ...inserted], url);
  const seed = document.getElementById("airi-page-search");
  if (!seed) return refusal("search-boundary");
  const search = stagePageSearchDelta(seed, patch.search, patch.sections),
    metadata = [];
  const palette = parse(patch.paletteHtml ?? "").getElementById("airi-code-palette"),
    livePalette = document.getElementById("airi-code-palette");
  if (Boolean(palette) !== Boolean(livePalette)) return refusal("palette-boundary");
  if (palette) metadata.push({ live: livePalette, copy: palette });
  const outlineDoc = parse(patch.outlineHtml ?? ""),
    nav = outlineDoc.querySelector("nav[data-reader-outline]"),
    liveNav = document.querySelector("nav[data-reader-outline]");
  if (Boolean(nav) !== Boolean(liveNav)) return refusal("outline-boundary");
  if (nav) {
    nav.dataset.compilerBase = url;
    metadata.push({ live: liveNav, copy: nav });
  }
  const navigation = outlineDoc.getElementById("reader-navigation"),
    liveNavigation = document.getElementById("reader-navigation");
  if (Boolean(navigation) !== Boolean(liveNavigation)) return refusal("navigation-boundary");
  if (navigation) metadata.push({ live: liveNavigation, copy: navigation });
  // Layout consumers observe this connected container before and after the
  // transaction. Retired roots are separately listed; detached DOM must never
  // become the next resident inventory.
  const consumers = new Map(),
    roots = [live];
  dispatchEvent(
    new CustomEvent("compiler:prepare-unit-patch", {
      detail: {
        from,
        to,
        roots,
        structure: true,
        paletteChanged: palette?.textContent !== livePalette?.textContent,
        accept: (name, transaction) => {
          if (consumers.has(name)) throw Error("duplicate patch consumer");
          consumers.set(name, transaction);
        },
      },
    }),
  );
  if (document.getElementById("reading-map-manifest") && !consumers.has("reading-map"))
    return refusal("reading-boundary");
  const valid = () => search.valid() && [...consumers.values()].every((value) => value.valid());
  const detail = {
    from,
    to,
    roots,
    removed,
    updated: updated.map((row) => row.live),
    outline: true,
    unitNative: true,
    commitConsumers: () => {
      search.commit();
      for (const value of consumers.values()) value.commit();
    },
  };
  if (!current() || !valid()) return refusal("consumer-superseded");
  if (!dispatchEvent(new CustomEvent("compiler:before-patch", { cancelable: true, detail })))
    return refusal("reader-veto");
  if (!current() || !valid() || busy(changes.map((row) => row.live))) return refusal("superseded-or-active");
  const depths = [...(nav?.querySelectorAll("[data-depth]") ?? [])].map((node) => Number(node.dataset.depth));
  const depthRange = depths.length ? { min: Math.min(...depths), max: Math.max(...depths) } : undefined;
  return commitDevelopmentPatch({
    touched,
    changes,
    inserted,
    updated,
    removed,
    orders,
    metadata,
    detail,
    to,
    url,
    preserved,
    depthRange,
    sourceDigest: patch.sourceDigest,
    sourceMeta: document.querySelector('meta[name="compiler-dev-source-meta"]')?.content,
  });
}

function stageFragments(changes, url) {
  for (const change of changes)
    if (change.html !== null) {
      const template = document.createElement("template");
      template.innerHTML = change.html;
      for (const element of template.content.querySelectorAll("[src]"))
        element.setAttribute("src", new URL(element.getAttribute("src"), url).href);
      // Shards nested in a whole section are fetched on demand like any root.
      for (const element of template.content.querySelectorAll("[data-shard-file]"))
        element.dataset.shardFile = new URL(element.dataset.shardFile, url).href;
      change.fragment = template.content;
    }
}
