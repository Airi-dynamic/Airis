import { measureSuffixRows, type SuffixRow } from "./suffix-text-layout";
import type { DslTextMeasurement, LayoutMutation } from "../measurement/dsl-text-measurement";
import { preparedTreeLayout } from "./tree-layout-summary";

export function treeSuffixGroup(row: HTMLElement, root: HTMLElement): HTMLElement {
  let group = row.closest<HTMLElement>(".xt-node,.xt-owned-prose")?.parentElement;
  while (group?.matches(".content-shard[data-logical-node]")) group = group.parentElement;
  return group ?? root;
}

/** Capture the renderer's original fields and native indentation. Both the
 * full renderer and the paged measurement producer use this recipe. */
export function treeTextRows(
  root: HTMLElement,
  scroller: HTMLElement | null,
  measure: DslTextMeasurement,
  measureSources = true,
  viewport = scroller?.clientWidth || root.clientWidth,
) {
  const rect = root.getBoundingClientRect(),
    padding = parseFloat(getComputedStyle(root).paddingRight) || 0,
    leading = scroller ? rect.left - scroller.getBoundingClientRect().left + scroller.scrollLeft : 0,
    filetree = Boolean(root.closest(".filetree"));
  const rows = [...root.querySelectorAll<HTMLElement>(".xt-row")].flatMap((row) => {
    const primary = row.querySelector<HTMLElement>(":scope > .xt-tree-primary"),
      main = primary?.querySelector<HTMLElement>(":scope > .xt-main");
    if (!primary || !main) return [];
    const structural = row.querySelector<HTMLElement>(":scope > .xt-tree-structural"),
      sources = row.querySelector<HTMLElement>(":scope > .xt-tree-sources"),
      offset = Math.max(0, row.getBoundingClientRect().left - rect.left),
      sample: SuffixRow = {
        host: row,
        // File names and their types form one identity. Its only trailing
        // field is the object's own responsibility, so continuation has no
        // empty type/RPC/result rows and never creates another tree member.
        primary: filetree ? primary : main,
        columnLimit: filetree ? Math.max(240, (viewport - leading - padding) * 0.6) : undefined,
        available: filetree ? Math.max(1, viewport - leading - padding - offset) : undefined,
        fields: filetree
          ? [row.querySelector<HTMLElement>(":scope > .xt-tree-comment")]
          : [
              primary.querySelector<HTMLElement>(":scope > .xt-type"),
              structural?.querySelector<HTMLElement>(":scope > .xt-rpc") ?? null,
              structural?.querySelector<HTMLElement>(":scope > .xt-result") ?? null,
              row.querySelector<HTMLElement>(":scope > .xt-tree-comment"),
            ],
        contents: filetree ? [] : [primary, ...(structural ? [structural] : [])],
        offset,
        group: treeSuffixGroup(row, root),
      };
    return [
      {
        row,
        offset,
        sample,
        source:
          measureSources && sources
            ? Math.ceil(
                measure.boxTextWidth(
                  sources.querySelector<HTMLElement>(".dsl-inline-sources") ?? sources,
                  true,
                ),
              ) + 12
            : 0,
      },
    ];
  });
  return { rows, padding, leading };
}

/** Tree structure supplies indentation and sibling groups. Primary text,
 * types, handoffs, results and comments use the shared layered allocator. */
export function createTreeTextLayout(measure: DslTextMeasurement) {
  return (block: HTMLElement): LayoutMutation => {
    const scroller = block.querySelector<HTMLElement>(":scope .xt-scroll");
    const viewport = scroller?.clientWidth || block.clientWidth || 640;
    const shared = preparedTreeLayout(block);
    const roots = [...block.querySelectorAll<HTMLElement>(".xt-root")].map((root) => {
      // The accepted shared summary already owns the full source gutter.
      // Restored windows only need current row offsets and suffix allocation.
      const { rows, padding, leading } = treeTextRows(root, scroller, measure, !shared, viewport);
      const forest = root.closest<HTMLElement>(".own-forest-row");
      const trailing = forest ? parseFloat(getComputedStyle(forest).paddingRight) || 0 : 0;
      const suffixes = measureSuffixRows(
        rows.map((row) => row.sample),
        measure,
        viewport,
        shared
          ? {
              gap: shared.summary.gap,
              maxColumn: shared.summary.maxColumn,
              target: (group, layer) => {
                const key = (group as HTMLElement).dataset.logicalNode,
                  target = key && shared.targets.get(key)?.targets[layer];
                if (typeof target !== "number") throw Error("文件树当前窗口缺少尾缀组摘要");
                return target;
              },
            }
          : undefined,
      );
      let main = Math.max(0, viewport - leading - trailing),
        source = 0;
      if (!shared)
        for (let index = 0; index < rows.length; index++) {
          main = Math.max(main, rows[index].offset + suffixes.widths[index] + padding + 6);
          source = Math.max(source, rows[index].source);
        }
      return { root, rows, suffixes, main, source };
    });
    let main = shared?.summary.main ?? 0,
      source = shared?.summary.source ?? 0;
    if (!shared)
      for (const root of roots) {
        main = Math.max(main, root.main);
        source = Math.max(source, root.source);
      }
    const showSources = block.classList.contains("is-tree-source-visible");
    return () => {
      block.classList.remove("is-tree-source-stacked");
      for (const plan of roots) {
        plan.suffixes.apply();
        plan.root.style.setProperty("--tree-content-width", `${main}px`);
        plan.root.style.setProperty("--tree-source-width", `${source}px`);
        plan.root.style.width = `${main + (showSources && source ? source + 12 : 0)}px`;
        for (const { row, offset } of plan.rows) {
          row.style.setProperty("--tree-row-offset", `${offset}px`);
          row.style.setProperty("--tree-available-width", `${Math.max(1, main - offset)}px`);
          row.style.setProperty("--tree-source-offset", `${Math.max(0, main - offset + 12)}px`);
        }
      }
    };
  };
}
