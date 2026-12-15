import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { readingLiveCss } from "../../reading/windows/reading-render-native";
import {
  minimapCssEnvironment,
  observeMinimapCssEnvironment,
} from "../../minimap/capture/minimap-css-environment";
import { minimapAuthorEnvironment } from "../../minimap/capture/minimap-environment";
import { openContextOutlineSelector } from "../../reader/outline/context-outline-layout";

let source = "",
  identity = "";
const css = () => {
  const value = readingLiveCss();
  if (value !== source) {
    source = value;
    identity = portableIndexCodec.digest(value);
  }
  return value;
};
let conditions = () => minimapCssEnvironment(css());

export function diagramContainsOpenContext(figure: HTMLElement): boolean {
  return !!figure.querySelector(
    [openContextOutlineSelector("source"), openContextOutlineSelector("section")].join(","),
  );
}
/** Native font reuse needs the actual author stylesheet and its active
 * conditions, including changes which do not resize the figure. An unknown
 * condition keeps the original strict font-epoch path. */
export function diagramCssEnvironment(includeContextOutline = true): string | null {
  const active = conditions();
  return active === null
    ? null
    : JSON.stringify([identity, active, minimapAuthorEnvironment(includeContextOutline), innerWidth]);
}

export function observeDiagramCssEnvironment(changed: () => void, signal: AbortSignal): void {
  conditions = observeMinimapCssEnvironment(css, changed, signal);
  conditions();
}
