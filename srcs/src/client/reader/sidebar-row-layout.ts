import { readingLiveCss } from "../reading/windows/reading-render-native";
import { namespaceMirror } from "../minimap/capture/minimap-dom-ids";
import { mirrorReadingCss } from "../minimap/capture/minimap-css";
import { waitForLayoutFonts } from "../reading/layout/layout-font-readiness";
import { yieldReaderTask } from "../virtual/cooperative-yield";
import { fitSymbolFrames } from "./outline/reader-symbol-layout";
/** A sidebar-owned, bounded layout pass. The minimap only consumes its result;
 * it never writes row metrics, mounts live records or adjusts scroll offsets. */
export async function measureSidebarRows<T>(
  surface: HTMLElement,
  rows: readonly T[],
  render: (row: T, index: number) => HTMLElement,
  signal: AbortSignal,
): Promise<number[]> {
  const width = surface.getBoundingClientRect().width - (surface.offsetWidth - surface.clientWidth);
  if (!width) return [];
  const pane = surface.closest<HTMLElement>("#pane-left") ?? surface.parentElement!;
  const root = pane.cloneNode(false) as HTMLElement;
  root.dataset.sidebarLayout = "";
  root.inert = true;
  root.ariaHidden = "true";
  root.style.cssText +=
    ";position:fixed!important;left:-100000px!important;top:0!important;width:" +
    pane.getBoundingClientRect().width +
    "px!important;height:auto!important;visibility:hidden!important;pointer-events:none!important;contain:layout style;";
  const view = surface.cloneNode(false) as HTMLElement;
  let child = view;
  view.style.cssText +=
    ";width:" + width + "px!important;height:auto!important;overflow:visible!important;flex:none!important;";
  for (
    let ancestor = surface.parentElement;
    ancestor && ancestor !== pane;
    ancestor = ancestor.parentElement
  ) {
    const shell = ancestor.cloneNode(false) as HTMLElement;
    shell.append(child);
    child = shell;
  }
  root.append(child);
  const actualList = surface.querySelector<HTMLElement>(":scope > ul,:scope > .reader-tree-spacer");
  const list = (actualList?.cloneNode(false) as HTMLElement) ?? document.createElement("div");
  list.replaceChildren();
  list.style.height = "auto";
  view.replaceChildren(list);
  namespaceMirror(root);
  // Keep layout-only row batches out of the giant reader's style scope.
  const sandbox = document.createElement("div");
  sandbox.inert = true;
  sandbox.ariaHidden = "true";
  sandbox.style.cssText =
    "position:fixed;left:-100000px;top:0;contain:layout style;visibility:hidden;pointer-events:none";
  const shadow = sandbox.attachShadow({ mode: "open" }),
    style = document.createElement("style");
  style.textContent =
    mirrorReadingCss(readingLiveCss(), "[data-sidebar-root]") +
    "\n[data-sidebar-layout] *{content-visibility:visible!important;animation:none!important;transition:none!important}";
  const html = document.createElement("html");
  html.dataset.sidebarRoot = "";
  for (const attr of document.documentElement.attributes)
    if (attr.name === "class" || attr.name === "style" || attr.name.startsWith("data-"))
      html.setAttribute(attr.name, attr.value);
  const body = document.createElement("body");
  body.className = document.body.className;
  body.style.margin = "0";
  body.append(root);
  html.append(body);
  shadow.append(style, html);
  document.body.append(sandbox);
  const result: number[] = [];
  try {
    for (let start = 0; start < rows.length; start += 24) {
      signal.throwIfAborted();
      const batch = rows.slice(start, start + 24).map((row, index) => {
        const el = render(row, start + index);
        namespaceMirror(el);
        el.style.position = "relative";
        el.style.top = "auto";
        el.style.height = "";
        return el;
      });
      list.replaceChildren(...batch);
      await waitForLayoutFonts(list, undefined, signal);
      signal.throwIfAborted();
      fitSymbolFrames(list);
      for (const el of batch) result.push(el.getBoundingClientRect().height);
      await yieldReaderTask();
    }
    return result;
  } finally {
    sandbox.remove();
  }
}
