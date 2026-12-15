import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { normalizeReadingCss, readingLiveCss } from "../../reading/windows/reading-render-native";
import type { ReadingRenderProfile } from "../../reading/windows/reading-render-fragment";
import { minimapAuthorEnvironment } from "../../minimap/capture/minimap-environment";
import type { LogicalDocumentPaths } from "../../logical/logical-document";

// Reuse within this page only. The shared publisher must supply the complete
// font/environment proof before these native summaries can cross sessions.
const session = portableIndexCodec.digest(crypto.getRandomValues(new Uint8Array(16)));
let previousCss = "",
  previousDigest = "";
export function nativeLayoutCssIdentity() {
  const css = normalizeReadingCss(readingLiveCss());
  if (css !== previousCss) {
    previousCss = css;
    previousDigest = portableIndexCodec.digest(css);
  }
  return previousDigest;
}

export type NativeLayoutOptions = {
  paths?: LogicalDocumentPaths;
  profile: ReadingRenderProfile;
  presentation: string;
  fontRevision: () => number;
  live?: HTMLElement;
};

export function nativeLayoutIdentity(
  kind: string,
  root: string,
  block: HTMLElement,
  available: number,
  options: NativeLayoutOptions,
  css: string,
  revision: number,
) {
  return (
    kind +
    "-layout:" +
    portableIndexCodec.digest(
      JSON.stringify([
        session,
        root,
        block.dataset.logicalNode,
        css,
        options.profile,
        available,
        innerWidth,
        innerHeight,
        devicePixelRatio,
        options.presentation,
        revision,
        block.className,
        // Reuse the native renderer's established environment proof. Boot,
        // drag and other lifecycle flags have their own reader transactions;
        // raw class lists would invalidate a complete layout at each handoff.
        minimapAuthorEnvironment(),
        document.documentElement.classList.contains("code-light") ? "light" : "dark",
        document.documentElement.dataset.theme,
        document.body.dataset.theme,
        document.documentElement.dataset.appearance,
      ]),
    )
  );
}
