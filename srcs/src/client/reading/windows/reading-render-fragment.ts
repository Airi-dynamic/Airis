import { layoutGanttFigures } from "../../figures/gantt/gantt-figures";
import { layoutAnalyticFigures, disposeAnalyticFigures } from "../../figures/analytic-figures";
import { ensureDiagramRuntime } from "../../diagram/diagram-runtime";
import {
  prepareReaderTypography,
  prepareReaderTypographyBatch,
} from "../../reader/preferences/reader-typography";
import type { ReadingNativeScene } from "./reading-render-native";
import type { LogicalPaintInputs } from "../../logical/map/logical-paint-inputs";
import {
  layoutNativeTextComponents,
  NATIVE_TEXT_COMPONENT_SELECTOR,
} from "../../figures/layout/custom-block-text-layout";
import { initNumericLayouts, disposeNumericLayouts } from "../../figures/layout/numeric-layout";
import { initChains, disposeChains } from "../../figures/chain";
import { initOwnershipLinks, disposeOwnershipLinks } from "../../reader/navigation/ownership-links";
import { waitForDslLayout, collectDslLayoutIssues } from "../../dsl/dsl-lifecycle";
import { containsLayoutOwner } from "../layout/layout-participants";
import { waitForLayoutFonts } from "../layout/layout-font-readiness";
import { decodeReadingImages } from "./reading-images";
import {
  prepareCodeProjections,
  layoutCodeProjections,
  CODE_PROJECTION_CSS,
} from "../../code/code-projection.mjs";
import { measureVirtualBox, virtualHeadingInset, type VirtualBox } from "../../virtual/virtual-box";
import { namespaceMirror } from "../../minimap/capture/minimap-dom-ids";
import {
  measureMinimapSubflows,
  releaseMinimapSubflows,
  type MinimapSubflow,
} from "../../minimap/minimap-subflows";

export const decodeFragmentImages = (root: HTMLElement, signal: AbortSignal) =>
  decodeReadingImages(root, signal, false, true);

export type ReadingRenderResource = {
  version: 1;
  html: string;
  ancestors: { tag: string; attributes: string; first?: boolean; last?: boolean }[];
  palette: [string, [string, string]][];
  articleAttributes?: [string, string][];
  inlineImages?: string[];
  /** Only locators explicitly injected by minimapFragment, never authored IDs. */
  generatedShards?: string[];
  /** Private navigation attributes observed in the final serialized clone. */
  previewNavigation?: {
    html?: [string, string, string, number][];
    ancestors?: [number, [string, string, string, number][]][];
    article?: [string, string][];
  };
};
export type ReadingRenderProfile = {
  width: number;
  fontScale: number;
  theme: "light" | "dark";
  codeFontScale?: number;
  dslFontScale?: number;
};
export type ReadingRenderedFragment = ReadingNativeScene;
export type ReadingLiveFragment = {
  element: HTMLElement;
  content?: HTMLElement;
  origin: number;
  height: number;
  box?: VirtualBox;
  components?: number[];
  headings?: [string, number, number?][];
  shards?: [string, VirtualBox, number[]][];
  subflows?: MinimapSubflow[];
  preparedIdentity?: string;
  /** Logical source and local boundary evidence, before preview rewriting.
   * sourceIdentity alone is never a certificate for reusing rendered pixels. */
  paint?: LogicalPaintInputs;
  syncView?: (figure?: HTMLElement) => boolean;
  viewFlowChanged?: boolean;
  dispose: () => void;
};

const projectionRoots = new WeakSet<Node>();

/** Obsolete native preparation must release its gate without waiting for an
 * unrelated font load. The selected profile still waits for real readiness. */
async function waitForFragmentFonts(root: HTMLElement, signal: AbortSignal): Promise<void> {
  await waitForLayoutFonts(root, undefined, signal);
}

function prepareProjectionStyles(mount: HTMLElement | ShadowRoot): void {
  const root = mount.getRootNode();
  if (projectionRoots.has(root)) return;
  const style = document.createElement("style");
  style.textContent = CODE_PROJECTION_CSS;
  (root instanceof ShadowRoot ? root : document.head).append(style);
  projectionRoots.add(root);
}

/** Pure content-to-DOM entry point. It never connects to the reader, measures
 * layout, loads an editor, or starts procedural presentation components. */
export function createReadingFragmentTree(
  resource: ReadingRenderResource,
  profile: ReadingRenderProfile,
  folds: ReadonlyMap<string, boolean> = new Map(),
  retainDOM = true,
) {
  const host = document.createElement("div");
  host.dataset.readingRenderSandbox = "";
  host.ariaHidden = "true";
  host.inert = true;
  host.style.cssText = `position:fixed;left:-100000px;top:0;width:${profile.width}px;height:1px;overflow:visible;pointer-events:none;contain:layout style;z-index:-100;--font-scale:${profile.fontScale}`;
  if (profile.codeFontScale !== undefined)
    host.style.setProperty("--code-font-scale", String(profile.codeFontScale));
  if (profile.dslFontScale !== undefined)
    host.style.setProperty("--dsl-font-scale", String(profile.dslFontScale));
  const article = document.createElement("article");
  article.className = "content";
  for (const [name, value] of resource.articleAttributes ?? [])
    if (!/^on/iu.test(name) && !["hidden", "inert", "contenteditable"].includes(name))
      article.setAttribute(name, value);
  article.classList.add("content");
  Object.assign(article.style, {
    boxSizing: "border-box",
    width: "100%",
    maxWidth: "none",
    margin: "0",
    paddingBlock: "0",
  });
  const palette = document.createElement("style");
  palette.textContent =
    (retainDOM ? "" : CODE_PROJECTION_CSS) +
    resource.palette
      .map(
        ([name, colors]) =>
          `[data-reading-render-sandbox] .${CSS.escape(name)}{color:${colors[profile.theme === "dark" ? 1 : 0]}}`,
      )
      .join("\n");
  if (palette.textContent) host.append(palette);
  host.append(article);
  let parent = article;
  const trailing: HTMLElement[] = [];
  const disclosures: HTMLDetailsElement[] = [];
  for (const ancestor of resource.ancestors) {
    const template = document.createElement("template");
    template.innerHTML = `<div${ancestor.attributes}></div>`;
    const node = document.createElement(ancestor.tag);
    for (const attr of [...template.content.firstElementChild!.attributes])
      node.setAttribute(attr.name, attr.value);
    node.removeAttribute("id");
    node.removeAttribute("hidden");
    node.style.marginBlock = "0";
    if (!ancestor.first) {
      node.style.paddingBlockStart = "0";
      node.style.borderBlockStartWidth = "0";
    }
    if (!ancestor.last) {
      node.style.paddingBlockEnd = "0";
      node.style.borderBlockEndWidth = "0";
    }
    // Invisible sibling sentinels preserve :first-child/:last-child semantics
    // when a virtual fragment starts in the middle of a rendered container.
    if (!ancestor.first) {
      const sentinel = document.createElement("span");
      sentinel.hidden = true;
      node.append(sentinel);
    }
    if (!ancestor.last) trailing.push(node);
    if (node instanceof HTMLDetailsElement) {
      disclosures.push(node);
      node.open = true;
      if (!ancestor.first) {
        const summary = document.createElement("summary");
        summary.hidden = true;
        node.prepend(summary);
      }
    }
    parent.append(node);
    parent = node;
  }
  const template = document.createElement("template");
  template.innerHTML = resource.html;
  template.content
    .querySelectorAll('iframe,object,embed,script:not([type="application/json"])')
    .forEach((node) => node.remove());
  if (resource.inlineImages)
    for (const image of template.content.querySelectorAll<HTMLImageElement>(
      "img[data-minimap-inline-image]",
    )) {
      const url = resource.inlineImages[Number(image.dataset.minimapInlineImage)];
      delete image.dataset.minimapInlineImage;
      if (url?.startsWith("data:image/")) image.src = url;
    }
  for (const node of template.content.querySelectorAll<HTMLElement>("*")) {
    for (const attr of [...node.attributes]) if (/^on/iu.test(attr.name)) node.removeAttribute(attr.name);
    if (node.id) {
      const id = node.id;
      const expanded = folds.get(id);
      if (expanded !== undefined) {
        if (node instanceof HTMLDetailsElement) node.open = expanded;
        else if (node.matches("[data-context-body],[data-section-body]")) node.hidden = !expanded;
        else if (node.closest("summary")) {
          const details = node.closest("details");
          if (details) details.open = expanded;
        }
      }
    }
    // Preview DOM must never be discovered as an article owner or a shard.
    node.removeAttribute("data-search-owner");
    node.removeAttribute("data-shard");
    node.removeAttribute("contenteditable");
  }
  const firstElement = template.content.firstElementChild,
    lastElement = template.content.lastElementChild;
  if (firstElement && firstElement === lastElement) {
    firstElement.setAttribute("data-minimap-content-root", "");
    for (const disclosure of disclosures) disclosure.dataset.readingFragmentDisclosure = "";
  }
  parent.append(template.content);
  namespaceMirror(host);
  if (retainDOM) prepareCodeProjections(parent);
  for (const node of trailing) {
    const sentinel = document.createElement("span");
    sentinel.hidden = true;
    node.append(sentinel);
  }
  return { host, article, firstElement, lastElement };
}

/** Layout is isolated from the article and owns no source models or shard leases.
 * The compiler pre-generation runner calls this same function. */
export async function prepareReadingFragment(
  resource: ReadingRenderResource,
  profile: ReadingRenderProfile,
  signal: AbortSignal,
  folds: ReadonlyMap<string, boolean> = new Map(),
  yieldLayout?: () => Promise<void>,
  retainDOM = false,
  mountRoot: HTMLElement | ShadowRoot = document.body,
  serialize?: (
    host: HTMLElement,
    article: HTMLElement,
    metrics: { height: number; origin: number; after: number },
  ) => ReadingRenderedFragment,
): Promise<ReadingRenderedFragment | ReadingLiveFragment> {
  if (
    resource.version !== 1 ||
    !Number.isFinite(profile.width) ||
    profile.width < 80 ||
    resource.html.length > 2 ** 22
  )
    throw new Error("Invalid reading render resource");
  signal.throwIfAborted();
  const { host, article, firstElement, lastElement } = createReadingFragmentTree(
    resource,
    profile,
    folds,
    retainDOM,
  );
  let retained = false;
  const dispose = () => {
    window.__airiDiagramUnmount?.(article);
    disposeAnalyticFigures(article);
    disposeChains(article);
    disposeNumericLayouts(article);
    disposeOwnershipLinks(article);
    host.remove();
  };
  try {
    await yieldLayout?.();
    signal.throwIfAborted();
    for (const image of article.querySelectorAll<HTMLImageElement>("img")) image.loading = "eager";
    if (retainDOM) prepareProjectionStyles(mountRoot);
    mountRoot.append(host);
    await waitForFragmentFonts(article, signal);
    // Decode staged native images before their fragment can be published. This
    // promise never drives the camera or blocks an input handler.
    await decodeFragmentImages(article, signal);
    signal.throwIfAborted();
    if (retainDOM) layoutCodeProjections(article);
    await yieldLayout?.();
    signal.throwIfAborted();
    await layoutReadingComponents(article, retainDOM, signal);
    await yieldLayout?.();
    signal.throwIfAborted();
    prepareReaderTypography(article);
    const rect = article.getBoundingClientRect();
    const first = firstElement?.getBoundingClientRect() ?? rect,
      last = lastElement?.getBoundingClientRect() ?? rect;
    const origin = Math.max(0, first.top - host.getBoundingClientRect().top);
    const height = Math.max(1, last.bottom - first.top);
    const after = Math.max(
      0,
      rect.bottom - last.bottom,
      parseFloat(getComputedStyle(lastElement ?? article).marginBottom) || 0,
    );
    if (retainDOM) {
      retained = true;
      host.style.position = "absolute";
      host.style.left = "0";
      host.style.zIndex = "";
      host.style.height = "auto";
      return {
        element: host,
        content: firstElement as HTMLElement,
        origin,
        height,
        subflows: firstElement ? measureMinimapSubflows(host, firstElement as HTMLElement) : [],
        headings: [...host.querySelectorAll<HTMLElement>("[data-rich-heading][data-minimap-origin-id]")].map(
          (node) => [
            node.dataset.minimapOriginId!,
            node.getBoundingClientRect().height,
            virtualHeadingInset(node),
          ],
        ),
        shards: [...host.querySelectorAll<HTMLElement>("[data-minimap-shard-address]")].map((node) => [
          node.dataset.minimapShardAddress!,
          measureVirtualBox(node),
          [...node.querySelectorAll(".custom-block,.source-context")].map(
            (child) => child.getBoundingClientRect().height,
          ),
        ]),
        components: [...(firstElement?.querySelectorAll(".custom-block,.source-context") ?? [])].map(
          (node) => node.getBoundingClientRect().height,
        ),
        box:
          firstElement === lastElement && firstElement
            ? measureVirtualBox(firstElement as HTMLElement)
            : undefined,
        dispose,
      } satisfies ReadingLiveFragment;
    }
    if (!serialize) throw Error("Non-retained fragment requires a build serializer");
    return serialize(host, article, { height, origin, after });
  } finally {
    if (!retained) dispose();
  }
}

async function layoutReadingComponents(
  article: HTMLElement,
  once: boolean,
  signal: AbortSignal,
): Promise<void> {
  const hasTextLayout = !!article.querySelector(NATIVE_TEXT_COMPONENT_SELECTOR);
  const hasNumeric = !!article.querySelector(".gauge,.bl-bit-layout,.bl-group");
  const hasChain = !!article.querySelector("[data-chain]");
  const hasOwnership = !!article.querySelector(".own-canvas.has-links");
  const hasDiagram = !!article.querySelector("[data-diagram]");
  signal.throwIfAborted();
  layoutGanttFigures(article);
  signal.throwIfAborted();
  if (hasTextLayout) layoutNativeTextComponents([article]);
  if (hasNumeric) await initNumericLayouts(article, { once });
  signal.throwIfAborted();
  if (article.querySelector("[data-figure]")) await layoutAnalyticFigures(article, { once: true, signal });
  signal.throwIfAborted();
  if (hasChain) await initChains(article, { once });
  signal.throwIfAborted();
  if (hasOwnership) initOwnershipLinks(article, { once });
  if (hasDiagram) {
    await ensureDiagramRuntime();
    signal.throwIfAborted();
    await window.__airiDiagramMount!(article, { once: true, signal });
  }
  if (containsLayoutOwner(article)) {
    const state = collectDslLayoutIssues(article);
    if (!once || state.pending.length || state.failed.length)
      await waitForDslLayout(article, 10000, { signal });
  }
}

/** Reuse decoded content as layout input, including procedural DSL. The staged
 * tree remains invisible until real component geometry has been measured. */
export async function reflowPreparedFragment(
  fragment: ReadingLiveFragment,
  profile: ReadingRenderProfile,
  signal: AbortSignal,
  mountRoot: HTMLElement,
): Promise<ReadingLiveFragment> {
  fragment.preparedIdentity = undefined;
  fragment.paint = undefined;
  const host = fragment.element,
    article = host.querySelector<HTMLElement>(".content"),
    content = fragment.content;
  if (!article || !content) throw Error("Prepared native fragment has no content tree");
  const dispose = fragment.dispose;
  fragment.dispose = () => {
    window.__airiDiagramUnmount?.(article);
    disposeAnalyticFigures(article);
    disposeChains(article);
    disposeNumericLayouts(article);
    disposeOwnershipLinks(article);
    dispose();
  };
  try {
    releaseMinimapSubflows(host);
    host.style.width = profile.width + "px";
    host.style.visibility = "";
    host.style.left = "-100000px";
    host.style.removeProperty("content-visibility");
    for (const [name, value] of Object.entries({
      "--font-scale": profile.fontScale,
      "--code-font-scale": profile.codeFontScale,
      "--dsl-font-scale": profile.dslFontScale,
    }))
      if (value !== undefined) host.style.setProperty(name, String(value));
    mountRoot.append(host);
    await waitForFragmentFonts(article, signal);
    await decodeFragmentImages(article, signal);
    signal.throwIfAborted();
    layoutCodeProjections(article);
    await layoutReadingComponents(article, true, signal);
    signal.throwIfAborted();
    prepareReaderTypography(article);
    const box = content.getBoundingClientRect();
    fragment.height = Math.max(1, box.height);
    fragment.origin = Math.max(0, box.top - host.getBoundingClientRect().top);
    fragment.box = measureVirtualBox(content);
    fragment.subflows = measureMinimapSubflows(host, content);
    fragment.headings = [
      ...host.querySelectorAll<HTMLElement>("[data-rich-heading][data-minimap-origin-id]"),
    ].map((node) => [
      node.dataset.minimapOriginId!,
      node.getBoundingClientRect().height,
      virtualHeadingInset(node),
    ]);
    fragment.shards = [...host.querySelectorAll<HTMLElement>("[data-minimap-shard-address]")].map((node) => [
      node.dataset.minimapShardAddress!,
      measureVirtualBox(node),
      [...node.querySelectorAll(".custom-block,.source-context")].map(
        (child) => child.getBoundingClientRect().height,
      ),
    ]);
    fragment.components = [...content.querySelectorAll(".custom-block,.source-context")].map(
      (node) => node.getBoundingClientRect().height,
    );
    host.style.left = "0";
    host.style.visibility = "hidden";
    return fragment;
  } catch (error) {
    fragment.dispose();
    throw error;
  }
}

/** Native DOM shares the real stylesheet. No serialization, SVG image decode,
 * pixel worker, or reader materialization is part of this bounded path. */
export function mountReadingFragment(
  resource: ReadingRenderResource,
  profile: ReadingRenderProfile,
  signal: AbortSignal,
  folds: ReadonlyMap<string, boolean> = new Map(),
  yieldLayout?: () => Promise<void>,
  mountRoot?: HTMLElement | ShadowRoot,
): Promise<ReadingLiveFragment> {
  return prepareReadingFragment(
    resource,
    profile,
    signal,
    folds,
    yieldLayout,
    true,
    mountRoot,
  ) as Promise<ReadingLiveFragment>;
}

/** Bounded native layout phases; procedural owners use the single-fragment path. */
export function createReadingFragmentBatchItem(
  resource: ReadingRenderResource,
  profile: ReadingRenderProfile,
  signal: AbortSignal,
  preparedTree?: ReturnType<typeof createReadingFragmentTree>,
) {
  if (
    resource.version !== 1 ||
    !Number.isFinite(profile.width) ||
    profile.width < 80 ||
    resource.html.length > 2 ** 22
  )
    throw Error("Invalid reading render resource");
  signal.throwIfAborted();
  const tree = preparedTree ?? createReadingFragmentTree(resource, profile, new Map(), true);
  for (const image of tree.article.querySelectorAll<HTMLImageElement>("img")) image.loading = "eager";
  return {
    ...tree,
    dispose: () => {
      window.__airiDiagramUnmount?.(tree.article);
      disposeAnalyticFigures(tree.article);
      disposeChains(tree.article);
      disposeNumericLayouts(tree.article);
      disposeOwnershipLinks(tree.article);
      tree.host.remove();
    },
  };
}
type BatchItem = ReturnType<typeof createReadingFragmentBatchItem>;
export function attachReadingFragmentBatch(item: BatchItem, mount: HTMLElement | ShadowRoot): void {
  prepareProjectionStyles(mount);
  if (item.host.parentNode !== mount) mount.append(item.host);
}
export async function readyReadingFragmentBatch(items: BatchItem[], signal: AbortSignal): Promise<void> {
  // Every isolated owner must activate its actual font subsets after all mounts.
  for (const item of items) item.article.getBoundingClientRect();
  if (items.length) await waitForFragmentFonts(items[0].article, signal);
  await Promise.all(items.map((item) => decodeFragmentImages(item.article, signal)));
  signal.throwIfAborted();
}
export async function layoutReadingFragmentBatch(items: BatchItem[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const articles = items.map((item) => item.article);
  layoutCodeProjections(articles);
  layoutNativeTextComponents(articles);
  for (const article of articles)
    if (article.querySelector(NATIVE_TEXT_COMPONENT_SELECTOR)) {
      const state = collectDslLayoutIssues(article);
      if (state.pending.length || state.failed.length) await waitForDslLayout(article, 10000, { signal });
    }
  prepareReaderTypographyBatch(articles);
  signal.throwIfAborted();
}
export function readReadingFragmentBatchMetrics({ article, host, firstElement, lastElement }: BatchItem) {
  const rect = article.getBoundingClientRect(),
    first = firstElement?.getBoundingClientRect() ?? rect,
    last = lastElement?.getBoundingClientRect() ?? rect;
  return {
    origin: Math.max(0, first.top - host.getBoundingClientRect().top),
    height: Math.max(1, last.bottom - first.top),
    after: Math.max(
      0,
      rect.bottom - last.bottom,
      parseFloat(getComputedStyle(lastElement ?? article).marginBottom) || 0,
    ),
  };
}
export function commitReadingFragmentBatch(item: BatchItem): void {
  item.host.style.position = "absolute";
  item.host.style.left = "0";
  item.host.style.zIndex = "";
  item.host.style.height = "auto";
}
export function collectReadingFragmentBatch(
  item: BatchItem,
  metrics: ReturnType<typeof readReadingFragmentBatchMetrics>,
): ReadingLiveFragment {
  const { host, firstElement, lastElement } = item;
  return {
    element: host,
    content: firstElement as HTMLElement,
    origin: metrics.origin,
    height: metrics.height,
    subflows: firstElement ? measureMinimapSubflows(host, firstElement as HTMLElement) : [],
    headings: [...host.querySelectorAll<HTMLElement>("[data-rich-heading][data-minimap-origin-id]")].map(
      (node) => [
        node.dataset.minimapOriginId!,
        node.getBoundingClientRect().height,
        virtualHeadingInset(node),
      ],
    ),
    shards: [...host.querySelectorAll<HTMLElement>("[data-minimap-shard-address]")].map((node) => [
      node.dataset.minimapShardAddress!,
      measureVirtualBox(node),
      [...node.querySelectorAll(".custom-block,.source-context")].map(
        (child) => child.getBoundingClientRect().height,
      ),
    ]),
    components: [...(firstElement?.querySelectorAll(".custom-block,.source-context") ?? [])].map(
      (node) => node.getBoundingClientRect().height,
    ),
    box:
      firstElement === lastElement && firstElement
        ? measureVirtualBox(firstElement as HTMLElement)
        : undefined,
    dispose: item.dispose,
  };
}
