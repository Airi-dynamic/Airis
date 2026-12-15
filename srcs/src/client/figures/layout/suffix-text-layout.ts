import { alignTrailingLayers, trailingRowLayout } from "../../../shared/trailing-alignment.mjs";
import type { DslTextMeasurement } from "../measurement/dsl-text-measurement";
import {
  placeLogicalReadingNode,
  releaseLogicalReadingNode,
} from "../../search/ui/presentation-mutations.mjs";

export type SuffixRow = {
  host: HTMLElement;
  primary: HTMLElement;
  fields: (HTMLElement | null)[];
  contents?: HTMLElement[];
  group?: unknown;
  offset?: number;
  /** Temporal actions own a column; their outcomes continue below them. */
  stacked?: boolean;
  /** Keep shared trailing columns within the domain's reading budget. */
  columnLimit?: number;
  /** Descriptions continue below their identity if their final columns overflow. */
  available?: number;
  /** A row with room assigned to it can wrap at that width. */
  wrapAtAvailable?: boolean;
};

/** Measure semantic fields independently of last frame's allocated tracks.
 * Adapters supply owners and groups; every DSL uses the same layered policy. */
export function measureSuffixRows(
  rows: SuffixRow[],
  measure: DslTextMeasurement,
  viewport: number,
  shared?: {
    gap: number;
    maxColumn: number;
    target: (group: unknown, layer: number) => number | undefined;
  },
) {
  const naturalWidth = (node: HTMLElement) => Math.ceil(measure.boxTextWidth(node)) + 2;
  const readableWidth = (node: HTMLElement, primary: boolean, available: number, wrapAtAvailable = false) => {
    const style = getComputedStyle(node),
      size = parseFloat(style.fontSize) || 12;
    if (primary && node.classList.contains("ft-primary")) {
      const label = node.querySelector<HTMLElement>(".ft-label"),
        main = label?.closest<HTMLElement>(".xt-main"),
        type = node.querySelector<HTMLElement>(":scope > .xt-type");
      if (label && main) {
        const prefix = Math.max(0, measure.boxTextWidth(main) - measure.boxTextWidth(label));
        // The identity may use the whole row. Only declared path/list
        // boundaries wrap; fold/glyph prefixes and atomic names still own
        // enough width, including when a source gutter follows the row.
        return Math.ceil(
          Math.max(
            Math.min(naturalWidth(node), available),
            prefix + measure.minimumInlineWidth(label) + 2,
            type ? measure.minimumInlineWidth(type) + 2 : 0,
          ),
        );
      }
    }
    if (
      style.whiteSpace === "nowrap" ||
      (!node.querySelector(".dsl-path-segment,wbr") &&
        /^[^\s\u3400-\u9fff]+$/u.test(node.textContent?.trim() ?? ""))
    )
      return naturalWidth(node);
    const cap = wrapAtAvailable
      ? available
      : Math.max(
          Math.min(primary ? 320 : 240, available),
          Math.min(size * (primary ? 56 : 40), available * (primary ? 0.8 : 0.5)),
        );
    let atomic = 0;
    const includeAtom = (atom: HTMLElement) => {
      if (
        atom.matches(".xt-code,.xt-prose,.xt-cond,.ft-description,code.xt-tick") ||
        getComputedStyle(atom).whiteSpace === "nowrap" ||
        (atom === node && !/flex$/u.test(style.display))
      )
        atomic = Math.max(atomic, measure.minimumInlineWidth(atom));
    };
    includeAtom(node);
    for (const atom of node.querySelectorAll<HTMLElement>(
      ".xt-code,.xt-prose,.xt-cond,.code-sem,code.xt-tick,.ft-label,.ft-description,.ft-kind,.own-badge",
    ))
      includeAtom(atom);
    const fileLabel = node.querySelector<HTMLElement>(".ft-label");
    if (fileLabel && getComputedStyle(fileLabel).whiteSpace === "nowrap") return naturalWidth(node);
    // Fixed prefixes (fold markers and badges) remain beside the first atom.
    // Reserve their frame even when a long identifier sets the readable floor.
    const children = [...node.children].filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && getComputedStyle(child).display !== "none",
    );
    const fixed = children
      .filter((child) => getComputedStyle(child).flexShrink === "0")
      .reduce((sum, child) => {
        const childStyle = getComputedStyle(child);
        return (
          sum +
          Math.max(measure.boxTextWidth(child), parseFloat(childStyle.flexBasis) || 0) +
          (parseFloat(childStyle.marginLeft) || 0) +
          (parseFloat(childStyle.marginRight) || 0)
        );
      }, 0);
    const gaps =
      /flex$/u.test(style.display) && !style.flexDirection.startsWith("column")
        ? Math.max(0, children.length - 1) * (parseFloat(style.columnGap) || 0)
        : 0;
    return Math.ceil(
      Math.max(Math.min(naturalWidth(node), cap), atomic + fixed + gaps + measure.horizontalBoxOf(style) + 2),
    );
  };
  const sizes = rows.map((row) => ({
    primary: readableWidth(row.primary, true, row.available ?? viewport, row.wrapAtAvailable),
    fields: row.fields.map((field) =>
      field ? readableWidth(field, false, row.available ?? viewport, row.wrapAtAvailable) : null,
    ),
    offset: row.offset ?? 0,
    group: row.group,
    stacked: row.stacked,
    available: row.available,
  }));
  const size = rows.length ? parseFloat(getComputedStyle(rows[0].primary).fontSize) || 12 : 12;
  const gap = shared?.gap ?? Math.ceil((size * 7) / 6),
    maxColumn =
      shared?.maxColumn ?? Math.min(Math.max(6, size * 0.6) * 100, rows[0]?.columnLimit ?? Infinity);
  // A wrapped flex item retains its allocated width even when its final legal
  // line breaks leave a large empty tail. Measure the ink at that allocation,
  // then let the enclosing card follow the occupied lines. Batch the probes so
  // every row is read against the same layout, including repeated remeasures.
  const probes: { probe: HTMLElement; index: number; field: number; width: number }[] = [];
  try {
    rows.forEach((row, index) => {
      if (!row.stacked) return;
      [row.primary, ...row.fields].forEach((node, field) => {
        if (!node) return;
        const width = field ? sizes[index].fields[field - 1]! : sizes[index].primary;
        const probe = node.cloneNode(true) as HTMLElement;
        probe.removeAttribute("id");
        probe.querySelectorAll("[id]").forEach((child) => child.removeAttribute("id"));
        probe.setAttribute("aria-hidden", "true");
        probe.setAttribute("data-search-ignore", "");
        probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;box-sizing:border-box;width:${width}px;min-width:0;max-width:none;margin:0;left:0;top:0`;
        probes.push({ probe, index, field, width });
        placeLogicalReadingNode(row.host, probe, null);
      });
    });
    for (const { probe, index, field, width } of probes) {
      const left = probe.getBoundingClientRect().left;
      const texts = document.createTreeWalker(probe, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let right = left;
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) right = Math.max(right, rect.right);
      }
      const style = getComputedStyle(probe);
      const occupied = Math.ceil(
        right - left + (parseFloat(style.paddingRight) || 0) + (parseFloat(style.borderRightWidth) || 0) + 2,
      );
      const fitted = Math.min(width, Math.max(1, occupied));
      if (field) sizes[index].fields[field - 1] = fitted;
      else sizes[index].primary = fitted;
    }
  } finally {
    probes.forEach(({ probe }) => releaseLogicalReadingNode(probe));
  }
  const plans: { starts: number[]; end: number }[] = alignTrailingLayers(sizes, {
    gap,
    maxColumn,
    sharedTarget: shared?.target,
  });
  const placements = plans.map((plan, index) => trailingRowLayout(sizes[index], plan.end)),
    widths = placements.map((placement) => Math.ceil(placement.width));
  return {
    sizes,
    gap,
    maxColumn,
    widths,
    apply() {
      rows.forEach((row, index) => {
        row.host.classList.add("dsl-suffix-row");
        const stacked = placements[index].stacked;
        row.host.classList.toggle("dsl-suffix-stacked", stacked);
        row.host.style.setProperty("--dsl-suffix-span", `${widths[index]}px`);
        row.contents?.forEach((node) => node.classList.add("dsl-suffix-contents"));
        const cell = (node: HTMLElement, start: number, width: number) => {
          node.classList.add("dsl-suffix-cell");
          node.style.setProperty("--dsl-suffix-start", `${Math.max(0, start)}px`);
          node.style.setProperty("--dsl-suffix-width", `${width}px`);
        };
        cell(row.primary, 0, sizes[index].primary);
        row.fields.forEach((field, layer) => {
          if (field)
            cell(
              field,
              stacked ? 0 : plans[index].starts[layer] - sizes[index].offset,
              sizes[index].fields[layer]!,
            );
          if (field) field.style.gridRow = stacked ? String(layer + 2) : "";
        });
      });
    },
  };
}
