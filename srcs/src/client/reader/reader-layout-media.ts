import type { ReaderPresentation } from "../../shared/reader/reader-presentation";
import { initReaderToolbarLayout } from "./reader-toolbar-layout";

let touch: MediaQueryList | undefined;

/** Touch targets must survive attaching a trackpad. Some Android browsers
 * expose touch points while reporting only a fine pointer. Individual gestures
 * still use the actual event's pointerType. */
export function readerTouchMedia(): MediaQueryList {
  return (touch ??= matchMedia(navigator.maxTouchPoints > 0 ? "all" : "(any-pointer: coarse)"));
}

export interface ReaderLayout {
  touch: boolean;
  compact: boolean;
  drawer: boolean;
  separateSearch: boolean;
}

/** Only the shell chooses between columns and drawers. An on-screen keyboard
 * or a pinch changes the visible area, not the width available for reflow. */
export function initReaderLayout(
  narrowWidth: number,
  presentation: Pick<ReaderPresentation, "outlineDrawerMaxWidth" | "searchDrawerMaxWidth">,
  canDock: () => boolean,
) {
  const root = document.documentElement;
  const toolbar = document.getElementById("topbar");
  const syncToolbar = initReaderToolbarLayout(toolbar);
  const narrow = matchMedia(`(max-width: ${narrowWidth}px)`);
  const drawerQuery = (maxWidth?: number) => (maxWidth ? matchMedia(`(max-width: ${maxWidth}px)`) : narrow);
  const outline = drawerQuery(presentation.outlineDrawerMaxWidth);
  const search = drawerQuery(presentation.searchDrawerMaxWidth);
  const touch = readerTouchMedia();
  const short = matchMedia("(max-height: 540px)");
  function read(): ReaderLayout {
    // Read the map rail at its new density, before choosing a column.
    const compact = narrow.matches || touch.matches;
    root.toggleAttribute("data-reader-touch", touch.matches);
    root.toggleAttribute("data-reader-compact", compact);
    const touchDrawer = touch.matches && (short.matches || narrow.matches || !canDock());
    return {
      touch: touch.matches,
      compact,
      drawer: outline.matches || touchDrawer,
      separateSearch: search.matches || touchDrawer,
    };
  }

  // Search may load on demand. Project its layout before the first measurement
  // and let the controller retain the focused editor when its launcher moves.
  function project(layout: ReaderLayout) {
    if (toolbar && toolbar.hasAttribute("data-reader-search-drawer") !== layout.separateSearch) {
      toolbar.toggleAttribute("data-reader-search-drawer", layout.separateSearch);
      toolbar.dispatchEvent(new Event("airi:search-layout"));
    }
    // Wrapping the toolbar changes the start of the article, even when the
    // drawer policy stays the same. Commit both before restoring the line.
    syncToolbar();
  }
  const initial = read();
  project(initial);
  return {
    initial,
    observe(commit: (layout: ReaderLayout) => void) {
      const update = () => {
        const next = read();
        project(next);
        commit(next);
      };
      for (const query of new Set([touch, narrow, outline, search, short]))
        query.addEventListener("change", update);
      addEventListener("resize", update, { passive: true });
      addEventListener("pageshow", update);
      addEventListener("airi:typography-commit", update);
      // The first native document window can take time to prepare.
      update();
    },
  };
}
