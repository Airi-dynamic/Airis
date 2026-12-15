import { namespaceMirror } from "./minimap-dom-ids";
import type { ReadingLiveFragment } from "../../reading/windows/reading-render-fragment";
import { sidebarNativeViewStyle } from "../minimap-sidebar-appearance";

/** Native navigation row, with its real ancestor selectors and custom
 * properties. Shared by live near views and build-time far preparation. */
export function sidebarFragment(
  pane: HTMLElement,
  surface: HTMLElement,
  node: HTMLElement | SVGSVGElement,
  width: number,
  height: number,
  rail = false,
): ReadingLiveFragment {
  const host = pane.cloneNode(false) as HTMLElement;
  host.dataset.minimapSidebar = "";
  host.inert = true;
  host.ariaHidden = "true";
  const view = surface.cloneNode(false) as HTMLElement;
  view.style.cssText = sidebarNativeViewStyle(surface);
  // Bookmark row addresses already include their list's block padding. Each
  // native row preserves only inline padding, so its wrapping width is exact
  // without adding the list's vertical inset again inside every fragment.
  if (surface.id === "bookmark-list") view.style.paddingBlock = "0";
  node.style.position = rail ? "absolute" : "relative";
  node.style.top = "0";
  node.style.marginBlock = "0";
  const list = surface.querySelector(":scope>ul,:scope>.reader-tree-spacer")?.cloneNode(false) as
    HTMLElement | undefined;
  if (list && !rail) {
    Object.assign(list.style, { margin: "0", padding: "0", listStyle: "none", height: "auto" });
    list.append(node);
    view.append(list);
  } else view.append(node);
  let child: HTMLElement = view;
  for (let parent = surface.parentElement; parent && parent !== pane; parent = parent.parentElement) {
    const shell = parent.cloneNode(false) as HTMLElement;
    Object.assign(shell.style, {
      display: "block",
      overflow: "visible",
      height: "auto",
      background: "transparent",
    });
    // A shallow <details> clone otherwise creates a browser-generated summary
    // that was never part of this navigation row.
    if (shell instanceof HTMLDetailsElement) {
      const summary = document.createElement("summary");
      summary.hidden = true;
      shell.append(summary);
    }
    shell.append(child);
    child = shell;
  }
  host.append(child);
  Object.assign(host.style, {
    position: "absolute",
    inset: "auto",
    width: width + "px",
    height: "auto",
    overflow: "visible",
    border: "0",
    background: "transparent",
  });
  namespaceMirror(host);
  return { element: host, content: node as HTMLElement, origin: 0, height, dispose: () => host.remove() };
}
