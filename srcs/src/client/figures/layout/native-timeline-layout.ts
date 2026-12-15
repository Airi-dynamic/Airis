import type { LogicalDocument, LogicalLayoutRecord } from "../../logical/logical-document";
import { logicalDirectoryCache } from "../../logical/logical-range";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { createMinimapNativeSandbox } from "../../minimap/capture/minimap-native-sandbox";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { createDslTextMeasurement } from "../measurement/dsl-text-measurement";
import { timelineTextFacts } from "./temporal-text-layout";
import { nativeStructureSource } from "./native-structure-source";
import {
  nativeLayoutCssIdentity,
  nativeLayoutIdentity,
  type NativeLayoutOptions,
} from "../measurement/native-layout-identity";
import {
  TimelineLayoutAccumulator,
  preparedTimelineLayout,
  preparedTimelineLayoutIdentity,
  setPreparedTimelineLayout,
  type TimelineLayoutSummary,
} from "./timeline-layout-summary";

const trace = new URL(location.href).searchParams.has("reader-timing");

/** A cold configuration scans accepted domain rows through disposable native
 * windows. Only time labels, indivisible text and source widths survive them.
 * The ordinary reader still owns window geometry, commit and cancellation. */
export async function prepareNativeTimelineLayouts(
  root: HTMLElement,
  source: LogicalDocument,
  signal: AbortSignal,
  options: NativeLayoutOptions,
) {
  const blocks = [
    ...(root.matches('.timeline[data-native-structure="timeline"]') ? [root] : []),
    ...root.querySelectorAll<HTMLElement>('.timeline[data-native-structure="timeline"]'),
  ];
  for (const block of blocks) {
    const started = performance.now();
    const scroll = block.querySelector<HTMLElement>(".tl-scroll");
    // A window containing only the header or legend has no event layout to
    // prepare. Defer its cold summary until the reader actually needs rows.
    if (!scroll?.querySelector(".tl-body")) continue;
    const available = scroll.clientWidth;
    if (!available) continue;
    const key = block.dataset.logicalNode;
    if (!key) continue; // A complete small native recipe already owns its rows.
    let domain: Awaited<ReturnType<typeof nativeStructureSource>> | undefined;
    for (;;) {
      signal.throwIfAborted();
      const revision = options.fontRevision(),
        css = nativeLayoutCssIdentity(),
        identity = nativeLayoutIdentity(
          "timeline",
          source.manifest.root,
          block,
          available,
          options,
          css,
          revision,
        ),
        live = options.live?.querySelector<HTMLElement>(`[data-logical-node="${CSS.escape(key)}"]`),
        held =
          live && preparedTimelineLayoutIdentity(live) === identity
            ? preparedTimelineLayout(live)
            : undefined,
        known = held ?? logicalDirectoryCache.getValue<TimelineLayoutSummary>(identity);
      if (known) {
        setPreparedTimelineLayout(block, known, identity);
        if (trace)
          console.debug(
            "[reader timing] timeline-summary",
            JSON.stringify({ source: held ? "held" : "cached", totalMs: performance.now() - started }),
          );
        break;
      }
      // A valid receipt already certifies this immutable domain. Resolve its
      // source path only when cold measurement actually needs authored rows.
      domain ??= await nativeStructureSource(
        source,
        key,
        "timeline",
        "tl-scroll",
        "tl-body",
        signal,
        options.paths,
      );
      if (!domain) break;
      const coldDomain = domain,
        sandbox = createMinimapNativeSandbox(undefined, { hidden: true });
      sandbox.configure(options.profile);
      const context = document.createElement("canvas").getContext("2d");
      if (!context) {
        sandbox.dispose();
        throw Error("时间线原生度量不可用");
      }
      const measure = createDslTextMeasurement(context),
        accumulator = new TimelineLayoutAccumulator(available),
        budget = createReaderTaskBudget(signal);
      let measured = 0;
      const visit = async (rows: LogicalLayoutRecord[]) => {
        measured += rows.length;
        const pause = budget();
        if (pause) await pause;
        const tree = await source.prepareRanges([{ from: rows[0].from, to: rows.at(-1)!.to }], signal, {
          paths: options.paths && source.createReadPaths({ seed: options.paths }),
          gap: async () => {
            const node = document.createElement("span");
            node.hidden = true;
            return node;
          },
        });
        tree.dataset.readingRenderSandbox = "";
        tree.style.width = options.profile.width + "px";
        tree.style.maxWidth = "none";
        tree.style.marginInline = "0";
        sandbox.body.append(tree);
        try {
          const current = tree.querySelector<HTMLElement>(`[data-logical-node="${CSS.escape(key)}"]`),
            body = current?.querySelector<HTMLElement>(".tl-body");
          if (!current || !body) throw Error("时间线原生窗口缺少领域外壳");
          current.className = block.className;
          await waitForLayoutFonts(tree, undefined, signal);
          accumulator.include(timelineTextFacts(body, measure));
        } finally {
          tree.remove();
          tree.replaceChildren();
        }
      };
      try {
        let batch: LogicalLayoutRecord[] = [],
          units = 0;
        for await (const row of coldDomain.rows()) {
          if (batch.length && (batch.length >= 32 || units + (row.textUnits ?? 0) > 65536)) {
            await visit(batch);
            batch = [];
            units = 0;
          }
          batch.push(row);
          units += row.textUnits ?? 0;
        }
        if (batch.length) await visit(batch);
        const measurementDone = performance.now();
        signal.throwIfAborted();
        if (
          identity !==
          nativeLayoutIdentity(
            "timeline",
            source.manifest.root,
            block,
            scroll.clientWidth,
            options,
            nativeLayoutCssIdentity(),
            options.fontRevision(),
          )
        )
          continue;
        const summary = accumulator.finish();
        logicalDirectoryCache.putValue(
          identity,
          summary,
          (identity.length + JSON.stringify(summary).length) * 2,
        );
        setPreparedTimelineLayout(block, summary, identity);
        if (trace)
          console.debug(
            "[reader timing] timeline-summary",
            JSON.stringify({
              source: "measured",
              rows: measured,
              measurementMs: measurementDone - started,
              totalMs: performance.now() - started,
              width: summary.contentWidth,
              label: summary.labelWidth,
            }),
          );
        break;
      } finally {
        sandbox.dispose();
      }
    }
  }
}
