import { DEFAULTS } from "../../reader/preferences/defaults";
import { $, lsSet } from "../../util";
import { captureReadingAnchor, restoreReadingAnchor } from "../reading-anchor";
import { notifyReaderLayout } from "./reader-geometry";
import { formatRangeValue, syncRangeControl } from "../../code/range-controls";
import { onReaderPreferencesResume } from "../../reader/preferences/reader-preferences-resume";

/** Early restoration owns geometry; controls commit changes with the same
 * anchor and mirror transaction used by typography. */
export function initSectionIndentControls(contentWrap: HTMLElement): void {
  const root = document.documentElement;
  const toggle = $("btn-section-hierarchy");
  const input = $<HTMLInputElement>("section-indent-size");
  const output = $("section-indent-size-value");
  if (!toggle || !input) return;
  const range = DEFAULTS.layout.sectionIndent;
  let enabled = root.dataset.sectionHierarchy !== "off";
  const saved = parseFloat(root.style.getPropertyValue("--section-indent-size"));
  let pixels = Number.isFinite(saved) ? saved : range.pixels;
  let frame = 0;
  const sync = () => {
    toggle.setAttribute("aria-pressed", String(enabled));
    input.disabled = !enabled;
    input.value = String(pixels);
    syncRangeControl(input);
    input.setAttribute("aria-valuetext", `${formatRangeValue(pixels)} 像素`);
    if (output) output.textContent = `${formatRangeValue(pixels)}px`;
  };
  const apply = () => {
    frame = 0;
    dispatchEvent(new Event("airi:typography-start"));
    const rect = contentWrap.getBoundingClientRect();
    const anchor = captureReadingAnchor(contentWrap, (rect.left + rect.right) / 2, innerHeight / 2);
    root.dataset.sectionHierarchy = enabled ? "on" : "off";
    root.style.setProperty("--section-indent-size", `${pixels}px`);
    dispatchEvent(new CustomEvent("airi:typography-style-change", { detail: { roots: [contentWrap] } }));
    restoreReadingAnchor(anchor);
    notifyReaderLayout("section-indent");
    dispatchEvent(new Event("airi:typography-commit"));
  };
  const schedule = () => {
    sync();
    if (!frame) frame = requestAnimationFrame(apply);
  };
  toggle.addEventListener("click", () => {
    enabled = !enabled;
    lsSet("airi-section-hierarchy", enabled ? "1" : "0");
    schedule();
  });
  input.addEventListener("input", () => {
    const value = Number(input.value);
    if (!Number.isFinite(value)) return;
    pixels = Math.max(range.min, Math.min(range.max, value));
    lsSet("airi-section-indent-size", String(pixels));
    schedule();
  });
  onReaderPreferencesResume(["airi-section-hierarchy", "airi-section-indent-size"], (saved) => {
    const hierarchy = saved.get("airi-section-hierarchy");
    const nextEnabled = hierarchy === "1" || (hierarchy !== "0" && range.enabled);
    const value = Number.parseFloat(saved.get("airi-section-indent-size") ?? "");
    const nextPixels = Number.isFinite(value)
      ? Math.max(range.min, Math.min(range.max, value))
      : range.pixels;
    if (nextEnabled === enabled && nextPixels === pixels) return;
    enabled = nextEnabled;
    pixels = nextPixels;
    schedule();
  });
  sync();
}
