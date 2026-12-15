import { captureMinimapFigureViews } from "../minimap-figure-view";
import { projectStoredShardCodeViews } from "../../code/code-view-state";
import { readRichHeadingSubset } from "../../reading/windows/rich-heading-content";
import { copyShardFolds } from "../../reading/windows/shard-fold-state";
import { readInlineContent } from "../../reading/windows/inline-content";
import { readShardContent } from "../../reading/windows/shard-content";
import {
  placeShardContent,
  minimapSearchPlacementIsAttribute,
} from "../../../shared/wire/shard-placement.mjs";
import { restoreVirtualFlowStyles } from "../../virtual/virtual-flow";
import { restoreHeadingContainment } from "../../reading/layout/heading-containment";
import { releaseEmptySection } from "../../reading/layout/empty-section";
import type { ReadingRenderResource } from "../../reading/windows/reading-render-fragment";
declare const __AIRI_MINIMAP_BUILD__: boolean;
const navigationNames = ["data-symbols-map", "data-symbols-index"];
/** A tiny DOM serialization records exact attribute bytes without serializing
 * the surrounding code tree again. Equal spellings carry their real count. */
function navigationAttributes(root: HTMLElement): [string, string, string, number][] {
  const records = new Map<string, [string, string, string, number]>();
  let marker: HTMLElement | undefined;
  for (const node of [root, ...root.querySelectorAll<HTMLElement>("[data-symbols-map],[data-symbols-index]")])
    for (const name of navigationNames) {
      const value = node.getAttribute(name);
      if (value === null) continue;
      marker ??= document.createElement("i");
      marker.setAttribute(name, value);
      const spelling = marker.outerHTML.slice(2, -5);
      marker.removeAttribute(name);
      const known = records.get(spelling);
      if (known) known[3]++;
      else records.set(spelling, [name, value, spelling, 1]);
    }
  return [...records.values()];
}
/** Keep the authored paint tree; source/search inventories and editor models
 * neither affect its layout nor belong in an inert preview or its cache key. */
export function stripMinimapPreviewMetadata(root: HTMLElement) {
  for (const outline of root.querySelectorAll(".ctx-outline")) outline.remove();
  for (const node of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
    for (const attr of [...node.attributes])
      if (
        attr.name === "data-minimap-flow-id" ||
        attr.name.startsWith("data-shard") ||
        attr.name.startsWith("data-search-") ||
        attr.name.startsWith("data-window-")
      )
        node.removeAttribute(attr.name);
    if (node.hasAttribute("data-code-artifact")) node.setAttribute("data-code-artifact", "preview");
    if (/^(?:airi-search|airi-shard)-\d+$/u.test(node.id)) node.removeAttribute("id");
  }
}
/** The deferred heading owns one presentation subtree. Use the same inert
 * parse and exact preview projection for its dependency evidence and injection;
 * generated search locators never reach the native preview paint tree. Keep
 * the heading's own lookup id outside this projection, including authored ids
 * that happen to use a generated-looking spelling. */
export function projectMinimapHeadingMarkup(markup: string | undefined): string | undefined {
  if (markup === undefined || markup === "") return markup;
  const template = document.createElement("template");
  template.innerHTML = markup;
  for (const node of [...template.content.children]) stripMinimapPreviewMetadata(node as HTMLElement);
  return template.innerHTML;
}
/** The description key and producer use the very same shell normalization. */
export function minimapShardShell(root: HTMLElement): HTMLElement {
  const shell = root.cloneNode(false) as HTMLElement;
  shell.removeAttribute("data-shard");
  shell.removeAttribute("data-virtual-box");
  for (const property of ["min-height", "height", "margin-top", "margin-bottom"])
    shell.style.removeProperty(property);
  return shell;
}
export function minimapAncestorShell(parent: HTMLElement): HTMLElement {
  const shell = parent.cloneNode(false) as HTMLElement;
  restoreHeadingContainment(parent, shell);
  releaseEmptySection(parent, shell);
  if (parent.id) shell.dataset.minimapOriginId = parent.id;
  // The isolated shell may contain only a body slice. Keep the color its
  // section head would have selected through :has() in the complete article.
  if (parent.classList.contains("reader-section") && !shell.style.getPropertyValue("--section-guide-color")) {
    const head = parent.querySelector<HTMLElement>(":scope > .section-head[data-section-depth]");
    const depth = head?.dataset.sectionDepth;
    if (depth && /^[1-6]$/u.test(depth))
      shell.style.setProperty("--section-guide-color", `var(--heading-h${depth})`);
  }
  for (const attr of [...shell.attributes])
    if (
      ["id", "hidden", "open", "inert", "data-minimap-flow-id"].includes(attr.name) ||
      attr.name.startsWith("data-search-") ||
      attr.name.startsWith("data-window-") ||
      attr.name.startsWith("data-shard-")
    )
      shell.removeAttribute(attr.name);
  if (parent.hasAttribute("data-virtual-box"))
    for (const property of ["height", "min-height", "margin-top", "margin-bottom"])
      shell.style.removeProperty(property);
  return shell;
}
export function minimapAncestorInputs(
  root: HTMLElement,
  article: HTMLElement,
  batch?: Map<HTMLElement, string>,
) {
  const result: ReadingRenderResource["ancestors"] = [];
  let child: Element = root;
  for (let parent = root.parentElement; parent && parent !== article; parent = parent.parentElement) {
    // Adjacent paragraphs share the normalized shells, but not first/last
    // placement. Keep the cache local to a synchronous presentation pass.
    let attributes = batch?.get(parent);
    if (attributes === undefined) {
      const shell = minimapAncestorShell(parent),
        markup = shell.outerHTML;
      attributes = markup.slice(shell.tagName.length + 1, markup.indexOf(">"));
      batch?.set(parent, attributes);
    }
    result.unshift({
      tag: parent.localName,
      attributes,
      first: parent.firstElementChild === child,
      last: parent.lastElementChild === child,
    });
    child = parent;
  }
  return result;
}

/** Only fully resident text can join the immediate mirror. Generated fold
 * toggles are part of the heading's paint, not independent layout owners. */
export function residentMinimapText(root: HTMLElement) {
  if (!root.matches(".section-head")) return root.outerHTML;
  const clone = root.cloneNode(true) as HTMLElement;
  restoreVirtualFlowStyles(root, clone);
  stripMinimapPreviewMetadata(clone);
  return clone.outerHTML;
}
export type MinimapHeadingObserver = (id: string, markup: string | undefined) => void;

function remoteMinimapShard(root: HTMLElement, signal: AbortSignal): Promise<string> | undefined {
  const { shardFile, shardDigest } = root.dataset;
  if (shardFile && shardDigest && !root.nextElementSibling?.matches("[data-window-content]"))
    return readShardContent(new URL(shardFile, document.baseURI).href, shardDigest, signal);
}

function pendingMinimapHeadings(root: HTMLElement): HTMLElement[] {
  return [
    ...(root.matches("[data-rich-heading]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-rich-heading]"),
  ].filter((heading) => heading.querySelector("[data-rich-heading-placeholder]"));
}

function readMinimapHeadings(headings: HTMLElement[], signal: AbortSignal) {
  const marker = document.getElementById("airi-rich-headings");
  if (
    headings.length &&
    marker?.dataset.shardDigest &&
    (marker.dataset.shardFile || marker.dataset.shardInline)
  )
    return readRichHeadingSubset(marker, headings, signal);
}

/** Warm shared source text without constructing a mirror or owning reader DOM. */
export async function prefetchMinimapFragment(root: HTMLElement, signal: AbortSignal): Promise<void> {
  const shards = root.matches("[data-shard]") ? [root] : root.querySelectorAll<HTMLElement>("[data-shard]");
  for (const shard of shards) {
    signal.throwIfAborted();
    const pending = remoteMinimapShard(shard, signal);
    if (pending) await pending;
  }
  const headings = readMinimapHeadings(pendingMinimapHeadings(root), signal);
  if (headings) await headings;
}

/** Read immutable content without acquiring a reader materialization lease. */
export async function minimapFragment(
  root: HTMLElement,
  article: HTMLElement,
  signal: AbortSignal,
  observeHeading?: MinimapHeadingObserver,
  observeSearchPlacement?: (stable: boolean) => void,
  inlineImages?: Map<string, number>,
): Promise<ReadingRenderResource> {
  const figureViews = captureMinimapFigureViews(
    root,
    typeof __AIRI_MINIMAP_BUILD__ === "undefined" || !__AIRI_MINIMAP_BUILD__,
  );
  const serialize = (node: HTMLElement) => {
    if (inlineImages)
      for (const image of [
        ...(node instanceof HTMLImageElement ? [node] : []),
        ...node.querySelectorAll<HTMLImageElement>("img[src]"),
      ]) {
        const url = image.getAttribute("src");
        if (!url?.startsWith("data:image/")) continue;
        const index = inlineImages.get(url) ?? inlineImages.size;
        inlineImages.set(url, index);
        image.removeAttribute("src");
        image.dataset.minimapInlineImage = String(index);
      }
    return node.outerHTML;
  };
  let html: string;
  const generatedShards: string[] = [];
  let navigation: [string, string, string, number][];
  if (root.matches("[data-shard]")) {
    const inline = root.nextElementSibling;
    if (inline?.matches("[data-window-content]")) html = await readInlineContent(inline, signal);
    else {
      const pending = remoteMinimapShard(root, signal);
      html = pending ? await pending : root.innerHTML;
    }
    observeSearchPlacement?.(
      root.namespaceURI === "http://www.w3.org/1999/xhtml" &&
        !root.matches(
          "script,style,textarea,title,xmp,iframe,noembed,noframes,noscript,plaintext,template",
        ) &&
        minimapSearchPlacementIsAttribute(html, root.dataset.shardPlacement),
    );
    html = placeShardContent(html, root.dataset.shardPlacement);
    const shell = minimapShardShell(root);
    shell.innerHTML = html;
    figureViews(shell)();
    copyShardFolds(root, shell);
    if (typeof __AIRI_MINIMAP_BUILD__ === "undefined" || !__AIRI_MINIMAP_BUILD__)
      projectStoredShardCodeViews(root, shell);
    stripMinimapPreviewMetadata(shell);
    navigation = navigationAttributes(shell);
    html = serialize(shell);
  } else {
    const clone = root.cloneNode(true) as HTMLElement;
    const projectFigureViews = figureViews(clone);
    if (typeof __AIRI_MINIMAP_BUILD__ === "undefined" || !__AIRI_MINIMAP_BUILD__)
      restoreVirtualFlowStyles(root, clone);
    // A shared grid/subgrid is one formatting context. Hydrate its immutable
    // payloads inside the mirror, without mounting the corresponding reader DOM.
    const originals = [...root.querySelectorAll<HTMLElement>("[data-shard]")];
    const nested = [...clone.querySelectorAll<HTMLElement>("[data-shard]")];
    const injected: { node: HTMLElement; id: string }[] = [];
    for (let i = 0; i < nested.length; i++) {
      const resource = await minimapFragment(
          originals[i],
          article,
          signal,
          observeHeading,
          observeSearchPlacement,
          inlineImages,
        ),
        template = document.createElement("template");
      template.innerHTML = resource.html;
      const node = template.content.firstElementChild as HTMLElement;
      node.dataset.minimapShardAddress = originals[i].id;
      injected.push({ node, id: originals[i].id });
      nested[i].replaceWith(template.content);
    }
    const headings = pendingMinimapHeadings(clone),
      pendingHeadings = readMinimapHeadings(headings, signal);
    if (pendingHeadings) {
      const catalogue = await pendingHeadings;
      signal.throwIfAborted();
      for (const heading of headings) {
        const placeholder = heading.querySelector("[data-rich-heading-placeholder]"),
          markup = projectMinimapHeadingMarkup(catalogue.get(heading.id));
        if (placeholder) observeHeading?.(heading.id, markup);
        if (placeholder && markup) {
          placeholder.outerHTML = markup;
          heading.style.removeProperty("min-height");
        }
      }
    }
    projectFigureViews();
    stripMinimapPreviewMetadata(clone);
    for (const { node, id } of injected)
      if (clone.contains(node) && node.dataset.minimapShardAddress === id) generatedShards.push(id);
    navigation = navigationAttributes(clone);
    html = serialize(clone);
  }
  signal.throwIfAborted();
  const ancestors: ReadingRenderResource["ancestors"] = [],
    ancestorNavigation: [string, string, string, number][][] = [];
  let child: Element = root;
  for (let parent = root.parentElement; parent && parent !== article; parent = parent.parentElement) {
    const shell = minimapAncestorShell(parent);
    const attributes = shell.outerHTML.slice(shell.tagName.length + 1, shell.outerHTML.indexOf(">"));
    ancestorNavigation.unshift(navigationAttributes(shell));
    ancestors.unshift({
      tag: parent.localName,
      attributes,
      first: parent.firstElementChild === child,
      last: parent.lastElementChild === child,
    });
    child = parent;
  }
  const navigationAncestors: [number, [string, string, string, number][]][] = ancestorNavigation.flatMap(
    (entries, i) => (entries.length ? [[i, entries] as [number, [string, string, string, number][]]] : []),
  );
  const navigationArticle: [string, string][] = navigationNames.flatMap((name) =>
    article.hasAttribute(name) ? [[name, article.getAttribute(name)!] as [string, string]] : [],
  );
  const previewNavigation = {
    ...(navigation.length ? { html: navigation } : {}),
    ...(navigationAncestors.length ? { ancestors: navigationAncestors } : {}),
    ...(navigationArticle.length ? { article: navigationArticle } : {}),
  };
  return {
    version: 1,
    html,
    ancestors,
    palette: [],
    articleAttributes: [...article.attributes].map((attr) => [attr.name, attr.value]),
    ...(generatedShards.length ? { generatedShards } : {}),
    ...(Object.keys(previewNavigation).length ? { previewNavigation } : {}),
  };
}

/** Disjoint flow roots include shell headings, not only content shards. */
export function minimapFlowRoots(
  article: HTMLElement,
  deferredCards?: WeakSet<HTMLDetailsElement>,
): HTMLElement[] {
  const result: HTMLElement[] = [],
    pending = [...article.children].reverse() as HTMLElement[];
  const atomic =
    "[data-shard],.section-head,[data-rich-heading],h1,h2,h3,h4,h5,h6,p,pre,table,ul,ol,figure,blockquote,.custom-block,.source-context,summary,svg,math,canvas";
  const contextFlow =
    ".source-context,.ctx-context,.ctx-body,.ctx-prose,.ctx-phase,.ctx-phase-content,.ctx-collection-list,.ctx-context-item,.ctx-context-item-card,.ctx-context-item-body,.ctx-overview-card,.ctx-overview-body,.ctx-common,.ctx-common-body";
  while (pending.length) {
    const node = pending.pop()!;
    if (node.matches("script,style,template,.ctx-stage-nav,.ctx-outline")) continue;
    const style = getComputedStyle(node);
    // Floating controls can be painted by an owning fragment, but they have
    // no vertical advance of their own. Context tools follow the code in DOM
    // order while sitting beside its heading, above that code's entire body.
    if (style.position === "absolute" || style.position === "fixed") continue;
    // Only the summary occupies space on a closed reader card. Even asking
    // for a child's float can lay out the whole skipped subtree and fetch its
    // fonts. Prepared maps still discover every address during compilation.
    if (deferredCards && node instanceof HTMLDetailsElement && node.hasAttribute("data-reader-flow")) {
      const summary = node.firstElementChild;
      if (!node.open && summary instanceof HTMLElement && summary.matches("summary")) {
        deferredCards.add(node);
        pending.push(summary);
        continue;
      }
    }
    // Each vertical fragment keeps the Context grid as an ancestor shell.
    // The parallel case grid still owns the combined height of its columns.
    if (node.matches(contextFlow) && node.querySelector("[data-shard]")) {
      pending.push(...([...node.children].reverse() as HTMLElement[]));
      continue;
    }
    if (
      node.matches("[data-shard],.section-head,table,.custom-block,.source-context") ||
      (node.matches(atomic) && !node.querySelector("[data-shard]"))
    ) {
      result.push(node);
      continue;
    }
    // Track sizing, flex distribution, columns and floating descendants share a
    // formatting context. Splitting their children changes native line wrapping
    // even if each child's nominal width matches. Determine this only while
    // building the topology; the scrolling path never walks these descendants.
    const shared =
      /grid|flex|table|flow-root/u.test(style.display) ||
      (style.columnCount !== "auto" && Number(style.columnCount) > 1) ||
      style.columnWidth !== "auto" ||
      [...node.children].some((child) => getComputedStyle(child).float !== "none");
    // Generic authored prose must not disappear just because its parent lacks
    // one of the compiler's known block classes. Empty decorative boxes also
    // participate in native flow and may own a nonzero CSS height.
    const text = [...node.childNodes].some(
      (child) => child.nodeType === Node.TEXT_NODE && !!child.textContent?.trim(),
    );
    if (shared || text || !node.children.length) result.push(node);
    else pending.push(...([...node.children].reverse() as HTMLElement[]));
  }
  // Placement locators follow source structure, not the selected root's ordinal.
  // A responsive grid can merge several roots without renaming later siblings.
  // Content addresses remain separate and omit this generated locator.
  const slots = new Map<Element, Map<Element, number>>();
  for (const root of result)
    if (!root.id) {
      const path: number[] = [];
      let node: Element = root;
      while (node !== article) {
        while (node.parentElement?.classList.contains("airi-code-frame")) node = node.parentElement;
        const parent = node.parentElement;
        if (!parent) break;
        let siblings = slots.get(parent);
        if (!siblings) {
          siblings = new Map(
            [...parent.children]
              .filter((child) => !child.matches("script,style,template,.ctx-stage-nav,.ctx-outline"))
              .map((child, i) => [child, i]),
          );
          slots.set(parent, siblings);
        }
        path.push(siblings.get(node) ?? 0);
        node = parent;
      }
      root.dataset.minimapFlowId = "flow:" + path.reverse().join(".");
    }
  return result;
}

/** An exact delivered layout already records its formatting boundaries. Resolve
 * those structural locators without re-reading every descendant's CSS. Unknown
 * or patched topology still uses the native boundary discovery above. */
export function preparedMinimapFlowRoots(
  article: HTMLElement,
  rows: readonly { id: string }[],
): HTMLElement[] | null {
  const children = new Map<Element, Element[]>(),
    used = new Set<Element>(),
    result: HTMLElement[] = [];
  for (const { id } of rows) {
    let node: Element | null = document.getElementById(id);
    if (!node && /^flow:\d+(?:\.\d+)*$/u.test(id)) {
      node = article;
      for (const part of id.slice(5).split(".")) {
        let slots = children.get(node);
        if (!slots) {
          slots = [...node.children].filter(
            (child) => !child.matches("script,style,template,.ctx-stage-nav,.ctx-outline"),
          );
          children.set(node, slots);
        }
        node = slots[Number(part)] ?? null;
        if (!node) break;
        if (node.classList.contains("airi-code-frame"))
          node = node.querySelector(":scope>pre.airi-code-surface") ?? node;
      }
    }
    if (!(node instanceof HTMLElement) || !article.contains(node) || used.has(node)) return null;
    used.add(node);
    result.push(node);
  }
  for (let i = 0; i < result.length; i++)
    if (rows[i].id.startsWith("flow:") && !result[i].id) result[i].dataset.minimapFlowId = rows[i].id;
  return result;
}
