/** One reading-state channel for prose and DSL blocks.
 *
 * The DOM carries only `data-reading="current"` (the section being read, or a
 * DSL block the reader landed in) and `data-reading="landed"` (the target of
 * the last settled navigation, decaying to current). Hover, focus and error
 * stay native (:hover, :focus-within, .has-runtime-error); styles subscribe in
 * reader-states.css. Nothing else writes the attribute.
 */
import { readingDslRoots } from "../reader/navigation/reader-target";
export { readingDslRoots } from "../reader/navigation/reader-target";
const landedMs = 1500;

/** The block a navigation landed on: a whole section for its title, otherwise the DSL root or prose block. */
function landingOf(target: Element): HTMLElement | null {
  if (/^H[1-6]$/.test(target.tagName) || target.closest(".section-head"))
    return target.closest<HTMLElement>("[data-reader-section]");
  const dsl = target.closest<HTMLElement>(readingDslRoots);
  if (dsl) {
    // Nested participants (a chain inside a block) light their outermost root.
    let root = dsl;
    for (
      let up = root.parentElement?.closest<HTMLElement>(readingDslRoots);
      up;
      up = up.parentElement?.closest<HTMLElement>(readingDslRoots)
    )
      root = up;
    return root;
  }
  const block = target.closest<HTMLElement>(".section-body > *");
  return block && !block.matches("[data-reader-section]") ? block : null;
}

export function initReadingState(contentWrap: HTMLElement): void {
  const written = new Set<HTMLElement>();
  let section: HTMLElement | null = null,
    block: HTMLElement | null = null,
    landed: HTMLElement | null = null,
    decay = 0;
  const paint = () => {
    const next = new Map<HTMLElement, string>();
    for (const [node, value] of [
      [section, "current"],
      [block, "current"],
      [landed, "landed"],
    ] as const)
      if (node?.isConnected) next.set(node, value);
    for (const node of written)
      if (!next.has(node)) {
        node.removeAttribute("data-reading");
        written.delete(node);
      }
    for (const [node, value] of next)
      if (node.dataset.reading !== value) {
        node.dataset.reading = value;
        written.add(node);
      }
  };
  const settle = () => {
    clearTimeout(decay);
    decay = 0;
    // A landed DSL block stays current while its section is being read; prose blocks just fade.
    if (landed?.matches(readingDslRoots)) block = landed;
    landed = null;
    paint();
  };
  // Reading acceptance is synchronous and independent of optional pixel jobs.
  // The resident runtime resolves addresses from the accepted DOM; a cold
  // minimap may initialize afterwards using this exact generation.
  addEventListener("compiler:prepare-unit-patch", (event) => {
    const detail = (event as CustomEvent).detail;
    const source = document.getElementById("reading-map-manifest");
    const demand = document.getElementById("reading-native-demand");
    if (
      !source ||
      (!["3", "4"].includes(source.dataset.nativeRender ?? "") && !demand) ||
      !detail?.roots?.every((root: Element) => contentWrap.contains(root))
    )
      return;
    const valid = () =>
      source.isConnected &&
      document.getElementById(source.id) === source &&
      (source.dataset.compilerGeneration ?? detail.from) === detail.from;
    detail.accept("reading-map", {
      valid,
      commit: () => {
        source.dataset.compilerGeneration = detail.to;
        source.dataset.compilerProjectionStale = detail.to;
        if (demand) demand.dataset.compilerGeneration = detail.to;
        paint();
      },
    });
  });
  addEventListener("airi:reading-location", (event) => {
    const id = (event as CustomEvent).detail?.id as string | undefined;
    section = id
      ? (document.getElementById(id)?.closest<HTMLElement>("[data-reader-section]") ?? null)
      : null;
    if (block && !section?.contains(block)) block = null;
    paint();
  });
  addEventListener("airi:reader-navigation", (event) => {
    const detail = (event as CustomEvent).detail ?? {};
    if (detail.active) {
      clearTimeout(decay);
      decay = 0;
      landed = null;
      paint();
      return;
    }
    const target =
      detail.status === "settled" && detail.target instanceof Element && contentWrap.contains(detail.target)
        ? detail.target
        : null;
    const next = target ? landingOf(target) : null;
    if (!next) return;
    if (block && block !== next) block = null;
    landed = next;
    paint();
    decay = window.setTimeout(settle, landedMs);
  });
  contentWrap.addEventListener("airi:content-evicting", (event) => {
    const root = (event as CustomEvent).detail?.root as Node | undefined;
    if (!root) return;
    for (const node of [...written])
      if (root.contains(node)) {
        node.removeAttribute("data-reading");
        written.delete(node);
      }
    if (section && root.contains(section)) section = null;
    if (block && root.contains(block)) block = null;
    if (landed && root.contains(landed)) {
      landed = null;
      clearTimeout(decay);
      decay = 0;
    }
  });
}
