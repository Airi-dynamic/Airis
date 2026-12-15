import { matchesReadingPresentation } from "./reading-presentation";
import { applyVirtualBox, prepareVirtualComponents, prepareVirtualHeading } from "../../virtual/virtual-box";
import { readingFontSignature } from "../windows/reading-render-native";
import { decodeMinimapProfileTable } from "../../../shared/minimap/minimap-profile-table.mjs";
let seedRecords = new WeakMap<HTMLElement, any[]>();
addEventListener("compiler:patch-committed", () => {
  seedRecords = new WeakMap();
});
/** Prepared geometry is an input to the existing virtual skeleton, never an
 * alternate minimap-only document. Mounted DOM remains authoritative. */
export function applyPreparedReadingGeometry(content: HTMLElement, prepared?: any[]): void {
  const marker = document.getElementById("reading-layout-seed");
  if (!marker && !prepared) return;
  const article = content.matches(".content") ? content : content.querySelector<HTMLElement>(".content");
  if (!article) return;
  try {
    let records = prepared ?? seedRecords.get(marker!);
    if (!records) {
      const text = marker!.textContent ?? "[]";
      records =
        marker!.getAttribute("type") === "application/x-airi-minimap-profiles"
          ? decodeMinimapProfileTable(text)
          : JSON.parse(text);
      seedRecords.set(marker!, records!);
    }
    const width = article.getBoundingClientRect().width,
      fontScale =
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--font-scale")) || 1,
      font = readingFontSignature(article);
    const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    const profile = records!.find(
      (row: any) =>
        matchesReadingPresentation(row.profile) &&
        (row.profile.dpr ?? 1) === (devicePixelRatio || 1) &&
        row.profile.theme === theme &&
        row.profile.width === width &&
        row.profile.fontScale === fontScale &&
        row.profile.fontSignature === font,
    );
    if (!profile) return;
    const updates: (() => void)[] = [];
    for (const [id, heights] of profile.components ?? []) {
      const root = document.getElementById(id);
      if (root && (prepared || !root.closest("[data-compiler-geometry-stale]")))
        updates.push(prepareVirtualComponents(root, heights));
    }
    for (const [id, box, inset] of [...profile.shards, ...profile.headings]) {
      const height = typeof box === "number" ? box : box.height;
      const el = document.getElementById(id);
      if (
        !el ||
        !Number.isFinite(height) ||
        height <= 0 ||
        (!prepared && el.closest("[data-compiler-geometry-stale]"))
      )
        continue;
      if (el.matches("[data-shard]") && el.childNodes.length) continue;
      if (el.hasAttribute("data-rich-heading") && el.dataset.richHeadingReady === "1") continue;
      const apply =
        typeof box === "object" && el.matches("[data-shard]")
          ? () => applyVirtualBox(el, box)
          : prepareVirtualHeading(el, height, inset);
      updates.push(() => {
        apply();
        el.dataset.readingMeasuredProfile = profile.key;
      });
    }
    const resident = [...article.querySelectorAll<HTMLElement>(".custom-block,.source-context")].filter(
      (el) => !el.closest("[data-shard]"),
    );
    // contain-intrinsic-size is a content-box fallback, while the captured
    // rectangle is a border box. Read insets together before writing any styles.
    const residentSizes = (profile.residents ?? []).flatMap(([i, height]: [number, number]) => {
      const el = resident[i];
      if (!el || !(height > 0) || (!prepared && el.closest("[data-compiler-geometry-stale]"))) return [];
      const style = getComputedStyle(el),
        inset = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
          (sum, key) => sum + (parseFloat(style[key as keyof CSSStyleDeclaration] as string) || 0),
          0,
        );
      return [
        {
          el,
          height: Math.max(0, height - inset),
          minimum: style.boxSizing === "border-box" ? height : Math.max(0, height - inset),
        },
      ];
    });
    for (const update of updates) update();
    for (const { el, height, minimum } of residentSizes) {
      el.style.containIntrinsicSize = "auto " + height + "px";
      if (
        el.matches(
          '[data-figure]:not([data-figure-ready="true"]),[data-diagram]:not(.is-layout-ready),[data-chain]:not([data-ch-ready="true"])',
        )
      ) {
        // Native content-visibility can reveal the SSR shell before the deferred
        // observer runs. Reserve its known space before that first reveal.
        el.dataset.readingFlowReservation = JSON.stringify({
          value: el.style.getPropertyValue("min-height"),
          priority: el.style.getPropertyPriority("min-height"),
        });
        el.style.setProperty("min-height", minimum + "px", "important");
      }
    }
    if (marker) marker.dataset.applied = profile.key;
  } catch (error) {
    console.warn("[reading geometry]", error);
  }
}
