import type { LogicalDocument, LogicalLayoutRecord } from "../../logical/logical-document";
import { logicalDirectoryCache } from "../../logical/logical-range";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { createMinimapNativeSandbox } from "../../minimap/capture/minimap-native-sandbox";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { layoutNativeTextComponents } from "./custom-block-text-layout";
import { nativeStructureSource } from "./native-structure-source";
import {
  nativeLayoutCssIdentity,
  nativeLayoutIdentity,
  type NativeLayoutOptions,
} from "../measurement/native-layout-identity";
import {
  preparedMatrixLayout,
  setPreparedMatrixLayout,
  type MatrixLayoutSummary,
} from "./matrix-layout-summary";

const trace = new URL(location.href).searchParams.has("reader-timing");

/** A matrix's authored cells occupy one comparison column each. Native
 * min/max-content probes include subgrid, continuation bands, real fonts,
 * semantic code and cell frames. The original track functions then allocate
 * the aggregate contributions at the requested width. */
export async function prepareNativeMatrixLayouts(
  root: HTMLElement,
  source: LogicalDocument,
  signal: AbortSignal,
  options: NativeLayoutOptions,
) {
  const selector = '.matrix[data-native-structure="matrix"]';
  const blocks = [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll<HTMLElement>(selector)];
  for (const block of blocks) {
    const started = performance.now(),
      scroll = block.querySelector<HTMLElement>(".mx-scroll");
    if (!scroll?.querySelector(".mx-grid")) continue;
    const available = scroll.clientWidth,
      key = block.dataset.logicalNode;
    if (!available || !key) continue;
    let domain: Awaited<ReturnType<typeof nativeStructureSource>> | undefined;
    for (;;) {
      signal.throwIfAborted();
      const revision = options.fontRevision(),
        css = nativeLayoutCssIdentity(),
        identity = nativeLayoutIdentity(
          "matrix",
          source.manifest.root,
          block,
          available,
          options,
          css,
          revision,
        ),
        live = options.live?.querySelector<HTMLElement>(`[data-logical-node="${CSS.escape(key)}"]`),
        held = live && preparedMatrixLayout(live),
        known =
          (held && held.identity === identity ? held.summary : undefined) ??
          logicalDirectoryCache.getValue<MatrixLayoutSummary>(identity);
      if (known) {
        setPreparedMatrixLayout(block, known, identity);
        block.style.setProperty("--mx-tracks", known.tracks);
        if (trace)
          console.debug(
            "[reader timing] matrix-summary",
            JSON.stringify({ source: "reused", totalMs: performance.now() - started }),
          );
        break;
      }
      // A valid receipt already certifies this immutable domain. Resolve its
      // source path only when cold measurement actually needs authored rows.
      domain ??= await nativeStructureSource(
        source,
        key,
        "matrix",
        "mx-scroll",
        "mx-grid",
        signal,
        options.paths,
      );
      if (!domain) break;
      const sandbox = createMinimapNativeSandbox(undefined, { hidden: true });
      sandbox.configure(options.profile);
      const minima: number[] = [],
        maxima: number[] = [],
        compact: boolean[] = [],
        budget = createReaderTaskBudget(signal);
      let allCompact = false,
        measured = 0;
      const visit = async (rows: LogicalLayoutRecord[]) => {
        measured += rows.length;
        const pause = budget();
        if (pause) await pause;
        const tree = await source.prepareRanges([{ from: rows[0].from, to: rows.at(-1)!.to }], signal, {
          paths: options.paths && source.createReadPaths({ seed: options.paths }),
          gap: async () => null,
        });
        tree.dataset.readingRenderSandbox = "";
        tree.style.width = options.profile.width + "px";
        tree.style.maxWidth = "none";
        tree.style.marginInline = "0";
        sandbox.body.append(tree);
        try {
          const current = tree.querySelector<HTMLElement>(`[data-logical-node="${CSS.escape(key)}"]`),
            grid = current?.querySelector<HTMLElement>(".mx-grid");
          if (!current || !grid) throw Error("矩阵原生窗口缺少领域外壳");
          current.className = block.className;
          await waitForLayoutFonts(tree, undefined, signal);
          layoutNativeTextComponents([current]);
          const columns = Number(current.style.getPropertyValue("--mx-cols")) + 1;
          allCompact = grid.classList.contains("mx-all-compact");
          const header = grid.querySelector<HTMLElement>(".mx-headrow");
          if (header)
            [...header.children].forEach(
              (cell, index) => (compact[index] = cell.classList.contains("mx-compact")),
            );
          const probe = (kind: "min" | "max", values: number[]) => {
            grid.style.gridTemplateColumns = `repeat(${columns}, ${kind}-content)`;
            // Read actual boxes rather than CSSOM's shortened decimal values
            // or a serialized repeat expression.
            const cells = grid.querySelector<HTMLElement>(".mx-r")!.children;
            for (let index = 0; index < cells.length; index++)
              values[index] = Math.max(values[index] ?? 0, cells[index].getBoundingClientRect().width);
          };
          probe("min", minima);
          probe("max", maxima);
        } finally {
          tree.remove();
          tree.replaceChildren();
        }
      };
      try {
        let batch: LogicalLayoutRecord[] = [],
          units = 0;
        for await (const row of domain.rows()) {
          if (batch.length && (batch.length >= 32 || units + (row.textUnits ?? 0) > 65536)) {
            await visit(batch);
            batch = [];
            units = 0;
          }
          batch.push(row);
          units += row.textUnits ?? 0;
        }
        if (batch.length) await visit(batch);
        signal.throwIfAborted();
        if (
          identity !==
          nativeLayoutIdentity(
            "matrix",
            source.manifest.root,
            block,
            scroll.clientWidth,
            options,
            nativeLayoutCssIdentity(),
            options.fontRevision(),
          )
        )
          continue;
        const preferred = minima.map((minimum, column) => Math.max(minimum, maxima[column] ?? 0));
        const stretches = minima.map((_, column) =>
          column === 0 ? allCompact || !compact.some(Boolean) : !compact[column],
        );
        const flexible = stretches.filter(Boolean).length;
        const extra = Math.max(0, available - 2 - preferred.reduce((total, width) => total + width, 0));
        const summary: MatrixLayoutSummary = {
          tracks: minima
            .map(
              (minimum, column) =>
                `minmax(${minimum}px, ${preferred[column] + (stretches[column] ? extra / flexible : 0)}px)`,
            )
            .join(" "),
        };
        logicalDirectoryCache.putValue(identity, summary, (identity.length + summary.tracks.length) * 2);
        setPreparedMatrixLayout(block, summary, identity);
        block.style.setProperty("--mx-tracks", summary.tracks);
        if (trace)
          console.debug(
            "[reader timing] matrix-summary",
            JSON.stringify({ source: "measured", rows: measured, totalMs: performance.now() - started }),
          );
        break;
      } finally {
        sandbox.dispose();
      }
    }
  }
}
