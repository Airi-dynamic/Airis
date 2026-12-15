/** Shared reader preferences. Source and chapter Contexts share width; chapter
 * directories start closed. Native mirrors use these same root variables. */
import type { OutlineViewport } from "./reader-outline-navigation";

const outlineSurfaces = new WeakMap<HTMLElement, ReturnType<OutlineViewport["surface"]>>();
export const contextOutlineSurface = (element: HTMLElement | null) =>
  element ? outlineSurfaces.get(element) : undefined;
export function registerContextOutlineSurface(
  element: HTMLElement,
  surface: ReturnType<OutlineViewport["surface"]>,
) {
  outlineSurfaces.set(element, surface);
}

export type ContextOutlineKind = "source" | "section";
export const contextOutlineAttributes = ["data-context-outline-disabled", "data-section-outline-enabled"];
export const contextOutlineWidthProperty = "--ctx-outline-width";
const kinds = ["source", "section"] as const;
export type ContextOutlineLayoutKey = readonly [string, string];
type Layout = { enabled: boolean; width?: number };
type Saved = Layout & { sectionEnabled: boolean };
let value: Saved | undefined;
function initialize() {
  if (value) return;
  value = { enabled: true, sectionEnabled: false };
  try {
    const saved = JSON.parse(localStorage.getItem("airi-context-outline") ?? "null");
    if (typeof saved?.enabled === "boolean") value.enabled = saved.enabled;
    if (typeof saved?.sectionEnabled === "boolean") value.sectionEnabled = saved.sectionEnabled;
    if (Number.isFinite(saved?.width) && saved.width >= 140 && saved.width <= 420) value.width = saved.width;
  } catch {
    /* Session-only preferences remain usable. */
  }
  apply();
}
function apply() {
  const root = document.documentElement;
  root.toggleAttribute(contextOutlineAttributes[0], !value!.enabled);
  root.toggleAttribute(contextOutlineAttributes[1], value!.sectionEnabled);
  if (value!.width) root.style.setProperty(contextOutlineWidthProperty, `${value!.width}px`);
  else root.style.removeProperty(contextOutlineWidthProperty);
}
export function contextOutlineLayout(kind: ContextOutlineKind = "source"): Layout {
  initialize();
  return { enabled: kind === "section" ? value!.sectionEnabled : value!.enabled, width: value!.width };
}
export function setContextOutlineLayout(next: Layout, kind: ContextOutlineKind = "source") {
  const previous = contextOutlineLayoutKey();
  if (contextOutlineLayout(kind).enabled === next.enabled && value!.width === next.width) return;
  if (kind === "section") value!.sectionEnabled = next.enabled;
  else value!.enabled = next.enabled;
  value!.width = next.width;
  apply();
  try {
    localStorage.setItem("airi-context-outline", JSON.stringify(value));
  } catch {
    /* Session-only. */
  }
  dispatchEvent(
    new CustomEvent("airi:context-outline-layout", {
      detail: changedContextOutlineKinds(previous, contextOutlineLayoutKey()),
    }),
  );
}
export function contextOutlineLayoutKey(): ContextOutlineLayoutKey {
  initialize();
  const column = String(value!.width ?? "auto");
  return [value!.enabled ? column : "", value!.sectionEnabled ? column : ""];
}
export function changedContextOutlineKinds(before: ContextOutlineLayoutKey, after: ContextOutlineLayoutKey) {
  return kinds.filter((_, i) => before[i] !== after[i]);
}
export function openContextOutlineSelector(kind: ContextOutlineKind) {
  return `.context-host .ctx-context--${kind} > [data-context-body]:not([hidden])`;
}
