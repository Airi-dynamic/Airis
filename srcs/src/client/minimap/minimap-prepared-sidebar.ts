import {
  minimapAuthorEnvironment,
  minimapAuthorInlineStyle,
  minimapEnvironmentAttribute,
  minimapPublicationBindings,
  minimapReaderChrome,
} from "./capture/minimap-environment";
import {
  minimapPublicationEnvironment,
  minimapPublicationIdentity,
} from "../../shared/minimap/minimap-publication-inputs.mjs";
import { readLiveProfiles } from "./minimap-prepared";
import { readingComponentScales } from "../reading/layout/reading-presentation";
import { readingFontSignature, readingStylesheetIdentity } from "../reading/windows/reading-render-native";
import { sidebarAppearance, nativeSidebarContentWidth } from "./minimap-sidebar-appearance";
let selections = new WeakMap<HTMLElement, { key: string; value: any }>();
document.fonts.addEventListener("loadingdone", () => {
  selections = new WeakMap();
});
addEventListener("compiler:patch-committed", () => {
  selections = new WeakMap();
});
addEventListener("airi:native-minimap-ready", () => {
  selections = new WeakMap();
});
export const sidebarContentWidth = nativeSidebarContentWidth;
/** Geometry and far images select the identical delivered sidebar profile. */
export function preparedSidebar(kind: string, element: HTMLElement): any | null {
  // Live rows can start while the parser is still receiving the optional
  // stylesheet and profile table. Only a delivered profile needs that CSS.
  const profiles = readLiveProfiles();
  if (!profiles.length) return null;
  const width = sidebarContentWidth(element),
    scales = readingComponentScales();
  const fontScale =
    parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--font-scale")) || 1;
  const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const environmentKey = JSON.stringify(
    [document.documentElement, document.body].map((node) =>
      [...node.attributes]
        .filter(({ name }) => minimapEnvironmentAttribute(name, false))
        .map(({ name, value }) => [
          name,
          name === "style" ? minimapAuthorInlineStyle(value, false).cssText : value,
        ]),
    ),
  );
  const publicationBindings = minimapPublicationBindings(),
    appearance = sidebarAppearance(element),
    stylesheet = readingStylesheetIdentity();
  const key = [
    environmentKey,
    JSON.stringify(publicationBindings),
    minimapReaderChrome(),
    stylesheet,
    appearance,
    kind,
    width,
    innerWidth,
    innerHeight,
    visualViewport?.width ?? innerWidth,
    visualViewport?.height ?? innerHeight,
    devicePixelRatio,
    theme,
    fontScale,
    scales.codeFontScale,
    scales.dslFontScale,
  ].join("/");
  const known = selections.get(element);
  if (known?.key === key) return known.value;
  const authorEnvironment = minimapAuthorEnvironment(false),
    font = readingFontSignature(element);
  const matchesSidebar = (sidebar: any) =>
    sidebar &&
    sidebar.width === width &&
    sidebar.fontSignature === font &&
    (sidebar.appearance === undefined || sidebar.appearance === appearance);
  const value =
    profiles.find(
      ({ profile: p, sidebars }: any) =>
        stylesheet !== null &&
        p.stylesheet === stylesheet &&
        minimapPublicationEnvironment(p.authorEnvironment) === authorEnvironment &&
        (!p.publicationAttributes?.length ||
          p.publicationBindings ===
            minimapPublicationIdentity(p.publicationAttributes, publicationBindings)) &&
        p.viewportWidth === innerWidth &&
        p.viewportHeight === innerHeight &&
        (p.viewportCssWidth === undefined || p.viewportCssWidth === (visualViewport?.width ?? innerWidth)) &&
        (p.viewportCssHeight === undefined ||
          p.viewportCssHeight === (visualViewport?.height ?? innerHeight)) &&
        (p.dpr ?? 1) === devicePixelRatio &&
        p.theme === theme &&
        p.fontScale === fontScale &&
        p.codeFontScale === scales.codeFontScale &&
        p.dslFontScale === scales.dslFontScale &&
        matchesSidebar(sidebars?.[kind]),
    )?.sidebars[kind] ?? null;
  selections.set(element, { key, value });
  return value;
}
