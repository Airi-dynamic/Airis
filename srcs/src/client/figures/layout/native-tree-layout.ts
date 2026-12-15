import type { LogicalDocument, LogicalLayoutRecord } from "../../logical/logical-document";
import { logicalDirectoryCache } from "../../logical/logical-range";
import { createMinimapNativeSandbox } from "../../minimap/capture/minimap-native-sandbox";
import { createDslTextMeasurement } from "../measurement/dsl-text-measurement";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { nativeStructureSource } from "./native-structure-source";
import {
  nativeLayoutCssIdentity,
  nativeLayoutIdentity,
  type NativeLayoutOptions,
} from "../measurement/native-layout-identity";
import { treeSuffixGroup, treeTextRows } from "./tree-text-layout";
import { measureSuffixRows } from "./suffix-text-layout";
import {
  NativeSuffixIndex,
  nativeSuffixTargets,
  type NativeSuffixFact,
} from "../measurement/native-suffix-index";
import { preparedTreeLayout, setPreparedTreeLayout, type TreeLayoutSummary } from "./tree-layout-summary";

const trace = new URL(location.href).searchParams.has("reader-timing");

/** Filetree shares its original sibling groups, indentation and source gutter.
 * Cold widths describe the complete authored tree, including folded members;
 * opening a branch does not renegotiate the other visible comparison columns. */
export async function prepareNativeTreeLayouts(
  root: HTMLElement,
  source: LogicalDocument,
  signal: AbortSignal,
  options: NativeLayoutOptions,
) {
  const selector = '.filetree[data-native-structure="filetree"]';
  const blocks = [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll<HTMLElement>(selector)];
  for (const block of blocks) {
    const started = performance.now(),
      scroll = block.querySelector<HTMLElement>(".xt-scroll"),
      body = scroll?.querySelector<HTMLElement>(".xt-root"),
      key = block.dataset.logicalNode;
    if (!body || !scroll?.clientWidth || !key) continue;
    const available = scroll.clientWidth;
    let domain: Awaited<ReturnType<typeof nativeStructureSource>> | undefined;
    for (;;) {
      signal.throwIfAborted();
      const revision = options.fontRevision(),
        css = nativeLayoutCssIdentity(),
        identity = nativeLayoutIdentity(
          "filetree",
          source.manifest.root,
          block,
          available,
          options,
          css,
          revision,
        ),
        live = options.live?.querySelector<HTMLElement>(`[data-logical-node="${CSS.escape(key)}"]`),
        held = live && preparedTreeLayout(live),
        known =
          (held?.identity === identity ? held.summary : undefined) ??
          logicalDirectoryCache.getValue<TreeLayoutSummary>(identity);
      let summary = known;
      if (!summary) {
        // Reusing a certified layout needs only this window's suffix targets.
        // The immutable domain path belongs to cold measurement, not reuse.
        domain ??= await nativeStructureSource(
          source,
          key,
          "filetree",
          "xt-scroll",
          "xt-root",
          signal,
          options.paths,
        );
        if (!domain) break;
        const sandbox = createMinimapNativeSandbox(undefined, { hidden: true });
        sandbox.configure(options.profile);
        const context = document.createElement("canvas").getContext("2d");
        if (!context) {
          sandbox.dispose();
          throw Error("文件树原生度量不可用");
        }
        const measure = createDslTextMeasurement(context),
          budget = createReaderTaskBudget(signal);
        let index: NativeSuffixIndex | undefined,
          sourceWidth = 0,
          padding = 0,
          leading = 0;
        const visit = async (rows: LogicalLayoutRecord[]) => {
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
              currentScroll = current?.querySelector<HTMLElement>(".xt-scroll"),
              currentBody = currentScroll?.querySelector<HTMLElement>(".xt-root");
            if (!current || !currentScroll || !currentBody) throw Error("文件树原生窗口缺少领域外壳");
            current.className = block.className;
            await waitForLayoutFonts(tree, undefined, signal);
            const fields = treeTextRows(currentBody, currentScroll, measure, true, available),
              layout = measureSuffixRows(
                fields.rows.map(({ sample }) => sample),
                measure,
                available,
              );
            if (!fields.rows.length) return;
            if (!index) {
              index = new NativeSuffixIndex(signal, { gap: layout.gap, maxColumn: layout.maxColumn });
              padding = fields.padding;
              leading = fields.leading;
            }
            const facts: [string, NativeSuffixFact][] = fields.rows.map((item, at) => {
              const group = (item.sample.group as HTMLElement).dataset.logicalNode,
                owner =
                  item.row.id ||
                  item.row.dataset.logicalNode ||
                  item.row.closest<HTMLElement>("[data-logical-node]")?.dataset.logicalNode;
              if (!group || !owner) throw Error("文件树度量缺少稳定领域身份");
              sourceWidth = Math.max(sourceWidth, item.source);
              const measured = layout.sizes[at];
              return [
                owner,
                {
                  group,
                  primary: measured.primary,
                  fields: measured.fields,
                  offset: measured.offset,
                  stacked: item.sample.stacked,
                  available: item.sample.available,
                },
              ];
            });
            await index.append(facts);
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
          if (!index) throw Error("文件树领域目录没有可排版行");
          const measurementDone = performance.now(),
            reduced = await index.finish(),
            reductionDone = performance.now();
          signal.throwIfAborted();
          if (
            identity !==
            nativeLayoutIdentity(
              "filetree",
              source.manifest.root,
              block,
              scroll.clientWidth,
              options,
              nativeLayoutCssIdentity(),
              options.fontRevision(),
            )
          ) {
            if (trace)
              console.debug(
                "[reader timing] tree-summary",
                JSON.stringify({
                  source: "environment-changed",
                  measurementMs: measurementDone - started,
                  reductionMs: reductionDone - measurementDone,
                  revision,
                  currentRevision: options.fontRevision(),
                }),
              );
            continue;
          }
          summary = {
            // Native offsets are fractional. Keep that extent for CSS to
            // quantize, rather than rounding floating subtraction noise up
            // into an extra whole CSS pixel of scroll canvas.
            main: Math.max(Math.max(0, available - leading), reduced.width + padding + 6),
            source: sourceWidth,
            ...index.rules,
            groups: reduced.groups,
          };
          logicalDirectoryCache.putValue(
            identity,
            summary,
            (identity.length + JSON.stringify(summary).length) * 2,
          );
          if (trace)
            console.debug(
              "[reader timing] tree-summary",
              JSON.stringify({
                source: "measured",
                rows: reduced.rows,
                measurementMs: measurementDone - started,
                reductionMs: reductionDone - measurementDone,
                totalMs: performance.now() - started,
                width: summary.main,
              }),
            );
        } finally {
          sandbox.dispose();
        }
      }
      const groups = new Set<string>();
      for (const row of body.querySelectorAll<HTMLElement>(".xt-row")) {
        const key = treeSuffixGroup(row, body).dataset.logicalNode;
        if (!key) throw Error("文件树当前窗口缺少父组身份");
        groups.add(key);
      }
      const targets = await nativeSuffixTargets(summary.groups, groups, signal);
      signal.throwIfAborted();
      if (
        identity !==
        nativeLayoutIdentity(
          "filetree",
          source.manifest.root,
          block,
          scroll.clientWidth,
          options,
          nativeLayoutCssIdentity(),
          options.fontRevision(),
        )
      )
        continue;
      setPreparedTreeLayout(block, { summary, targets, identity });
      if (known && trace)
        console.debug(
          "[reader timing] tree-summary",
          JSON.stringify({ source: "reused", totalMs: performance.now() - started }),
        );
      break;
    }
  }
}
