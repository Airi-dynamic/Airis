import type {
  LogicalDocument,
  LogicalDocumentPaths,
  LogicalLayoutRecord,
} from "../../logical/logical-document";
import { logicalDirectoryCache } from "../../logical/logical-range";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { createMinimapNativeSandbox } from "../../minimap/capture/minimap-native-sandbox";
import { waitForLayoutFonts } from "../../reading/layout/layout-font-readiness";
import { createDslTextMeasurement } from "../measurement/dsl-text-measurement";
import { layoutNativeTextComponents } from "./custom-block-text-layout";
import { measureSuffixRows } from "./suffix-text-layout";
import { tabularSuffixRows } from "./tabular-text-layout";
import { nativeStructureChild, nativeStructureChildren } from "./native-structure-source";
import {
  NativeSuffixIndex,
  nativeSuffixTargets,
  type NativeSuffixRules,
  type NativeSuffixFact,
} from "../measurement/native-suffix-index";
import {
  nativeLayoutCssIdentity,
  nativeLayoutIdentity,
  type NativeLayoutOptions,
} from "../measurement/native-layout-identity";
import {
  preparedByteTableLayout,
  byteTableTracks,
  setPreparedByteTableLayout,
  type ByteTableLayoutSummary,
} from "./byte-table-layout-summary";

const trace = new URL(location.href).searchParams.has("reader-timing");

async function tableRows(
  source: LogicalDocument,
  key: string,
  signal: AbortSignal,
  paths?: LogicalDocumentPaths,
) {
  if (!source.layout) return null;
  const body = await source.node(key, signal, paths),
    bounds = await source.position(body, signal, paths),
    first = await source.layout.locate(bounds.from, signal);
  // Earlier generations expose the complete byte group as one formatting
  // record. Keep their original renderer; they have no independent table rows.
  if (first.value.from !== bounds.from || first.value.to > bounds.to) return null;
  const last = bounds.to <= first.value.to ? first : await source.layout.locate(bounds.to - 1, signal);
  return {
    records: last.ordinal - first.ordinal + 1,
    async *rows(): AsyncGenerator<LogicalLayoutRecord> {
      for await (const row of source.layout!.byExtent(bounds.from, bounds.to, signal)) {
        signal.throwIfAborted();
        if (row.value.structure !== "bytelayout" || row.value.from < bounds.from || row.value.to > bounds.to)
          throw Error("字节精确表与原生排版目录不一致");
        yield row.value;
      }
    },
  };
}

async function firstHeader(
  source: LogicalDocument,
  block: HTMLElement,
  signal: AbortSignal,
  paths?: LogicalDocumentPaths,
) {
  const owner = await source.node(block.dataset.logicalNode!, signal, paths),
    content = (await nativeStructureChild(source, owner, "reader-block", signal, paths)) ?? owner,
    body = await nativeStructureChild(source, content, "bl-body", signal, paths);
  if (!body || !source.layout) throw Error("字节布局缺少原生正文");
  for await (const child of nativeStructureChildren(source, body, signal, paths)) {
    if (!child.node.tag) continue;
    const classes =
      (await source.attributes(child.node, signal)).find((row) => row.name === "class")?.value ?? "";
    if (!classes.split(/\s+/u).includes("bl-group")) continue;
    for await (const member of nativeStructureChildren(source, child.node, signal, paths)) {
      if (!member.node.tag) continue;
      const canvas = await nativeStructureChild(source, member.node, "bl-table-canvas", signal, paths),
        table = canvas && (await nativeStructureChild(source, canvas, "bl-table", signal, paths));
      if (!table) continue;
      const bounds = await source.position(table, signal, paths),
        row = await source.layout.locate(bounds.from, signal);
      if (row.value.from !== bounds.from || row.value.to > bounds.to) throw Error("字节精确表缺少独立表头");
      return row.value;
    }
  }
  throw Error("字节布局缺少首张精确表");
}

async function tableRules(
  source: LogicalDocument,
  block: HTMLElement,
  available: number,
  signal: AbortSignal,
  options: NativeLayoutOptions,
) {
  const identity = nativeLayoutIdentity(
      "byte-table-rules",
      source.manifest.root,
      block,
      available,
      options,
      nativeLayoutCssIdentity(),
      options.fontRevision(),
    ),
    known = logicalDirectoryCache.getValue<NativeSuffixRules>(identity);
  if (known) return known;
  const row = await firstHeader(source, block, signal, options.paths),
    sandbox = createMinimapNativeSandbox(undefined, { hidden: true });
  sandbox.configure(options.profile);
  try {
    const tree = await source.prepareRanges([{ from: row.from, to: row.to }], signal, {
      paths: options.paths && source.createReadPaths({ seed: options.paths }),
    });
    tree.dataset.readingRenderSandbox = "";
    tree.style.width = options.profile.width + "px";
    tree.style.maxWidth = "none";
    tree.style.marginInline = "0";
    tree.style.setProperty("--topbar-h", getComputedStyle(block).getPropertyValue("--topbar-h"));
    sandbox.body.append(tree);
    const component = tree.querySelector<HTMLElement>(
      '[data-logical-node="' + CSS.escape(block.dataset.logicalNode!) + '"]',
    );
    if (component) component.className = block.className;
    await waitForLayoutFonts(tree, undefined, signal);
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw Error("字节精确表的首行度量不可用");
    const measure = createDslTextMeasurement(context),
      rows = tabularSuffixRows(tree, measure);
    if (!rows.length) throw Error("字节精确表的首行度量不可用");
    const measured = measureSuffixRows(rows, measure, available),
      rules = { gap: measured.gap, maxColumn: measured.maxColumn };
    if (
      identity ===
      nativeLayoutIdentity(
        "byte-table-rules",
        source.manifest.root,
        block,
        available,
        options,
        nativeLayoutCssIdentity(),
        options.fontRevision(),
      )
    )
      logicalDirectoryCache.putValue(identity, rules, (identity.length + JSON.stringify(rules).length) * 2);
    return rules;
  } finally {
    sandbox.dispose();
  }
}

/** Byte strips keep their original proportional renderer. Their exact table
 * consumes the same accepted field rows with global column/suffix facts. */
export async function prepareNativeByteTableLayouts(
  root: HTMLElement,
  source: LogicalDocument,
  signal: AbortSignal,
  options: NativeLayoutOptions,
) {
  const selector = '.bytelayout[data-native-structure="bytelayout"]',
    blocks = [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll<HTMLElement>(selector)];
  for (const block of blocks)
    for (const table of block.querySelectorAll<HTMLElement>(".bl-group .bl-table")) {
      const key = table.dataset.logicalNode,
        scroll = table.closest<HTMLElement>(".bl-layout-scroll"),
        available = scroll?.clientWidth;
      if (!key || !available || !block.dataset.logicalNode) continue;
      const started = performance.now();
      let domain: Awaited<ReturnType<typeof tableRows>> | undefined;
      for (;;) {
        signal.throwIfAborted();
        const identity = nativeLayoutIdentity(
            "byte-table",
            source.manifest.root,
            table,
            available,
            options,
            nativeLayoutCssIdentity(),
            options.fontRevision(),
          ),
          live = options.live?.querySelector<HTMLElement>('[data-logical-node="' + CSS.escape(key) + '"]'),
          held = live && preparedByteTableLayout(live),
          known =
            (held?.identity === identity ? held.summary : undefined) ??
            logicalDirectoryCache.getValue<ByteTableLayoutSummary>(identity);
        if (known) {
          setPreparedByteTableLayout(table, { summary: known, identity });
          if (trace)
            console.debug(
              "[reader timing] byte-table-summary",
              JSON.stringify({ source: "reused", totalMs: performance.now() - started }),
            );
          break;
        }
        domain ??= await tableRows(source, key, signal, options.paths);
        if (!domain) break;
        if (
          !table.querySelector("[data-logical-gap]") &&
          table.querySelectorAll(":scope > .bl-row,:scope > .bl-column-head").length === domain.records
        )
          break;
        const rules = await tableRules(source, block, available, signal, options),
          sandbox = createMinimapNativeSandbox(undefined, { hidden: true });
        sandbox.configure(options.profile);
        const context = document.createElement("canvas").getContext("2d");
        if (!context) {
          sandbox.dispose();
          throw Error("字节精确表度量不可用");
        }
        const measure = createDslTextMeasurement(context),
          index = new NativeSuffixIndex(signal, rules),
          budget = createReaderTaskBudget(signal);
        let range = 0,
          size = 0,
          sourceWidth = 0,
          measured = 0,
          description = 0;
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
          tree.style.setProperty("--topbar-h", getComputedStyle(block).getPropertyValue("--topbar-h"));
          sandbox.body.append(tree);
          try {
            const current = tree.querySelector<HTMLElement>('[data-logical-node="' + CSS.escape(key) + '"]'),
              component = current?.closest<HTMLElement>(".bytelayout");
            if (!current || !component) throw Error("字节精确表窗口缺少领域外壳");
            component.className = block.className;
            await waitForLayoutFonts(tree, undefined, signal);
            layoutNativeTextComponents([component]);
            const samples = tabularSuffixRows(current, measure),
              layout = measureSuffixRows(samples, measure, available, { ...rules, target: () => undefined }),
              tracks = byteTableTracks(current);
            range = Math.max(range, tracks.range);
            size = Math.max(size, tracks.size);
            sourceWidth = Math.max(sourceWidth, tracks.source);
            measured += samples.length;
            await index.append(
              samples.map<[string, NativeSuffixFact]>((sample, at) => {
                const row = sample.host.closest<HTMLElement>(".bl-row,.bl-column-head"),
                  location = row?.querySelector<HTMLElement>(":scope > .xt-loc"),
                  length = row?.querySelector<HTMLElement>(":scope > .bl-size");
                if (!row?.dataset.logicalNode || !location || !length)
                  throw Error("字节精确表行缺少稳定身份");
                for (const cell of [sample.primary, ...sample.fields])
                  if (cell) description = Math.max(description, measure.minimumInlineWidth(cell) + 2);
                if (row.classList.contains("bl-column-head"))
                  description = Math.max(description, measure.boxTextWidth(sample.primary) + 2);
                return [
                  row.dataset.logicalNode,
                  {
                    group: key,
                    primary: layout.sizes[at].primary,
                    fields: layout.sizes[at].fields,
                    offset: 0,
                  },
                ];
              }),
            );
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
          const reduced = await index.finish(),
            targets = (await nativeSuffixTargets(reduced.groups, [key], signal)).get(key)?.targets ?? [];
          signal.throwIfAborted();
          if (
            identity !==
            nativeLayoutIdentity(
              "byte-table",
              source.manifest.root,
              table,
              scroll!.clientWidth,
              options,
              nativeLayoutCssIdentity(),
              options.fontRevision(),
            )
          )
            continue;
          const summary: ByteTableLayoutSummary = {
            range,
            size,
            source: sourceWidth,
            description,
            targets,
            ...rules,
          };
          logicalDirectoryCache.putValue(
            identity,
            summary,
            (identity.length + JSON.stringify(summary).length) * 2,
          );
          setPreparedByteTableLayout(table, { summary, identity });
          if (trace)
            console.debug(
              "[reader timing] byte-table-summary",
              JSON.stringify({ source: "measured", rows: measured, totalMs: performance.now() - started }),
            );
          break;
        } finally {
          sandbox.dispose();
        }
      }
    }
}
