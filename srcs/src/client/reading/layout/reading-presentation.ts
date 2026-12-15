import { DEFAULTS } from "../../reader/preferences/defaults";
/** Flow-affecting capabilities are part of a screenshot's layout identity.
 * Resolve the initial state before the search controller has initialized. */
export function readingPresentationState(): { globalSearch: "available" | "offline" | "absent" } {
  if (
    !document.querySelector("[data-gs-pane]") ||
    !["gs-input", "gs-results", "gs-count", "pane-right"].every((id) => document.getElementById(id))
  )
    return { globalSearch: "absent" };
  return { globalSearch: "available" };
}
export function readingComponentScales(): { codeFontScale: number; dslFontScale: number } {
  const style = getComputedStyle(document.documentElement);
  return {
    codeFontScale: parseFloat(style.getPropertyValue("--code-font-scale")) || DEFAULTS.codeFontScale,
    dslFontScale: parseFloat(style.getPropertyValue("--dsl-font-scale")) || DEFAULTS.dslFontScale,
  };
}
export function matchesReadingPresentation(profile: {
  presentation?: { globalSearch: string };
  viewportWidth?: number;
  viewportHeight?: number;
  codeFontScale?: number;
  dslFontScale?: number;
}): boolean {
  const indent = DEFAULTS.layout.sectionIndent;
  const savedIndent = Number.parseFloat(
    document.documentElement.style.getPropertyValue("--section-indent-size"),
  );
  // Delivered geometry uses the default section flow. Custom indentation is
  // measured by the live renderer rather than borrowing those frozen boxes.
  if (
    (document.documentElement.dataset.sectionHierarchy !== "off") !== indent.enabled ||
    (Number.isFinite(savedIndent) ? savedIndent : indent.pixels) !== indent.pixels
  )
    return false;
  // Frozen profiles use the default Context columns. Custom directory widths
  // and chapter directories need the live renderer's actual prose geometry.
  const root = document.documentElement;
  if (
    root.hasAttribute("data-context-outline-disabled") ||
    root.hasAttribute("data-section-outline-enabled") ||
    root.style.getPropertyValue("--ctx-outline-width")
  )
    return false;
  const scales = readingComponentScales();
  if (
    (profile.codeFontScale ?? DEFAULTS.codeFontScale) !== scales.codeFontScale ||
    (profile.dslFontScale ?? DEFAULTS.dslFontScale) !== scales.dslFontScale
  )
    return false;
  if (
    profile.viewportHeight !== undefined &&
    (profile.viewportHeight !== innerHeight || profile.viewportWidth !== innerWidth)
  )
    return false;
  return (
    !profile.presentation || profile.presentation.globalSearch === readingPresentationState().globalSearch
  );
}
