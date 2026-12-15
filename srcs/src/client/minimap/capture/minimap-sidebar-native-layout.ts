import { layoutExplorerTrack } from "../../reader/outline/reader-explorer-track";
import {
  mountSidebarNativeRow,
  type SidebarNativeContext,
  type SidebarNativeInput,
} from "./minimap-sidebar-native-surface";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { prepareReaderTypographyBatch } from "../../reader/preferences/reader-typography";
import { fitSymbolFrames } from "../../reader/outline/reader-symbol-layout";
export async function layoutSidebarNativeRows(context: SidebarNativeContext, inputs: SidebarNativeInput[]) {
  const mounted: ReturnType<typeof mountSidebarNativeRow>[] = [];
  try {
    for (const input of inputs) mounted.push(mountSidebarNativeRow(context, input));
    // All islands exist before the first layout read. Font subsets are still
    // selected by actual row text, and each island keeps its own optical pass.
    await Promise.all(mounted.map(({ live }) => waitForLayoutFonts(live)));
    prepareReaderTypographyBatch(mounted.map(({ live }) => live));
    for (const { live } of mounted) fitSymbolFrames(live);
    const measured = mounted.map(({ live }) => {
      const content = live.querySelector<HTMLElement>("[data-minimap-content-root]");
      if (!content) throw Error("Missing native sidebar content");
      const box = content.getBoundingClientRect(),
        host = live.getBoundingClientRect(),
        origin = box.top - host.top;
      if (content.classList.contains("reader-tree-section")) layoutExplorerTrack(content, box.height);
      return { live, height: box.height, origin };
    });
    for (const { live, origin } of measured) live.style.top = -origin + "px";
    return measured.map(({ live, height, origin }) => ({ markup: live.outerHTML, height, origin }));
  } finally {
    for (const row of mounted) row.dispose();
  }
}
declare global {
  interface Window {
    minimapSidebarLayout: typeof layoutSidebarNativeRows;
  }
}
window.minimapSidebarLayout = layoutSidebarNativeRows;
