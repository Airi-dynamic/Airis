/** Pack validated source bytes and the exact position/hover records for
 * each file. Symbol relationships and reader attachments are separate inputs
 * to later stages and cannot change these file payloads. */
import { canonical, digest } from "../storage/content-identity.mjs";
import { canonicalRecord } from "./records/navigation-ordered-data.mjs";
import { NAV_LIMIT } from "./navigation-protocol.mjs";
import {
  readerCodePool,
  sourceCodeArtifact,
  sourceLanguage,
  codeArtifactWindow,
  CODE_TOKEN_KEY,
  CODE_DISPLAY_KEY,
  SOURCE_WINDOW_DISPLAY_KEY,
} from "../renderer/code/code-display.mjs";
import { ioConcurrency, mapPool } from "../execution/execution-access.mjs";
import {
  canonicalLanguage,
  isSupportedCodeLanguage,
} from "../../scripts/authoring/comments/code-language-registry.mjs";
import {
  SOURCE_POSITION_ABI,
  sourceWindowMaxColumn,
  sourceWindowDisplayOrigin,
  sourceWindowNewlines,
} from "../../src/shared/source/source-window-geometry.mjs";

import { navigationSourceWindow, SOURCE_WINDOW } from "./navigation-source-window.mjs";
export { SOURCE_WINDOW };
export const OCCURRENCE_WINDOW = 2048;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/**
 * 悬停 markdown 里的已支持语言代码块。未知语言保留原始 Markdown。
 *
 * 抽成一个函数是因为它要在两处切出**同一批**片段：预取时按键去重算一遍，装填时再按序取用。
 * 两处各写一遍正则的话，改了一处就会在取用时查不到 —— 而查不到的表现是代码块静默消失，
 * 不是报错，最坏的那种失效。
 */
const HOVER_CODE_BLOCK = /```([a-zA-Z0-9_+-]+)[ \t]*\r?\n([\s\S]*?)\r?\n```/g;
const hoverCodeBlocks = (markdown) =>
  [...(markdown ?? "").matchAll(HOVER_CODE_BLOCK)]
    .filter((match) => isSupportedCodeLanguage(match[1]))
    .map((match) => ({ fenceLanguage: match[1], language: canonicalLanguage(match[1]), text: match[2] }));

/**
 * 从预取表里取展示产物，取不到就**当场失败**。
 *
 * 预取与取用必须切出同一批片段。漏掉一条时这里的产物是 undefined，而 JSON 序列化会把
 * 这个键直接丢掉 —— 页面上少一段高亮，构建却照过。半套产物比构建失败更糟，所以宁可在
 * 源头炸掉。键里带着整段源码，报错只截前 60 个字符。
 */
const prebuiltDisplay = (table, file, text, language = sourceLanguage(file)) => {
  const key = language + ":" + text;
  const value = table.get(key);
  if (!value) throw Error(`missing prebuilt code display for ${JSON.stringify(key.slice(0, 60))}`);
  return value;
};

/** Keep a click within one bounded CAS object even in unusually dense source files. */
export function partitionOccurrences(name, records) {
  let occurrenceWindow = OCCURRENCE_WINDOW;
  for (;;) {
    const buckets = new Map();
    for (const item of records) {
      // Include a long identifier in each touched window; query offsets stay exact.
      for (
        let i = Math.floor(item.start / occurrenceWindow);
        i <= Math.floor((item.end - 1) / occurrenceWindow);
        i++
      ) {
        if (!buckets.has(i)) buckets.set(i, []);
        buckets
          .get(i)
          .push([item.start, item.end, item.guide === undefined ? `s:${item.symbol}` : `g:${item.guide}`]);
      }
    }
    const grouped = [...buckets]
      .sort(([a], [b]) => a - b)
      .map(([bucket, items]) => [
        String(bucket),
        [...new Map(items.map((item) => [JSON.stringify(item), item])).values()].sort(
          (a, b) => a[0] - b[0] || a[1] - b[1] || compare(a[2], b[2]),
        ),
      ]);
    if (
      grouped.every(
        ([, items]) =>
          Buffer.byteLength(JSON.stringify({ version: 1, kind: "occurrences", refs: [], items })) <=
          NAV_LIMIT,
      )
    )
      return { occurrenceWindow, grouped };
    if (occurrenceWindow === 1)
      throw Error(`${name}: semantic positions at one byte exceed the resource budget`);
    occurrenceWindow = Math.max(1, Math.floor(occurrenceWindow / 2));
  }
}

function hoverCodeRefs(items) {
  return [
    ...new Map(
      items.flatMap((item) => (item.blocks ?? []).map(({ codeRef }) => [codeRef.hash, codeRef])),
    ).values(),
  ];
}

function partitionHovers(name, records) {
  for (let window = 512; window >= 1; window /= 2) {
    const groups = new Map();
    for (const item of records) {
      const buckets = new Set(item.queryOffset === undefined ? [] : [Math.floor(item.queryOffset / window)]);
      for (
        let bucket = Math.floor(item.start / window);
        bucket <= Math.floor((item.end - 1) / window);
        bucket++
      )
        buckets.add(bucket);
      for (const bucket of buckets) {
        const items = groups.get(bucket) ?? [];
        items.push(item);
        groups.set(bucket, items);
      }
    }
    if (
      [...groups.values()].every(
        (items) =>
          Buffer.byteLength(
            JSON.stringify({ version: 1, kind: "hovers", refs: hoverCodeRefs(items), items }),
          ) <= NAV_LIMIT,
      )
    )
      return { window, groups };
  }
  throw Error(`hover records exceed one navigation page at the same position: ${name}`);
}

export async function assembleNavigationFiles(
  graph,
  { orderedFiles, sourceBytes, byFile, hovers, hoverByFile, stage, onProgress },
  partitions,
) {
  // Validate source bytes before looking up a completed partition. Neither a
  // caller-supplied hash nor a previous proof may mask stale source contents.
  const filePlans = new Map();
  for (const [name, file] of orderedFiles) {
    if (partitions) {
      const inputs = {
        name,
        source: file.hash,
        display: CODE_DISPLAY_KEY,
        language: file.language ?? null,
        scope: file.semanticScope ?? null,
        occurrences: byFile.get(name) ?? [],
        hovers: hovers ? (hoverByFile.get(name) ?? []) : null,
      };
      const identity = { normalized: digest(canonicalRecord(inputs)) };
      filePlans.set(name, { inputs: identity, prepared: await partitions.prepare("source-file", identity) });
    }
  }
  const missingFiles = orderedFiles.filter(([name]) => filePlans.get(name)?.prepared.status !== "hit");
  const contentPlans = new Map(),
    occurrencePlans = new Map(),
    hoverPlans = new Map();
  const displayLanguage = (name, file) => (file.language === "text" ? "text" : sourceLanguage(name));
  for (const [name, file] of missingFiles) {
    for (const [kind, target, fields] of [
      [
        "source-content",
        contentPlans,
        {
          display: CODE_DISPLAY_KEY,
          ...(displayLanguage(name, file) !== sourceLanguage(name) ? { language: "text" } : {}),
        },
      ],
      ["occurrence-content", occurrencePlans, { occurrences: byFile.get(name) ?? [] }],
      ...(hovers ? [["hover-content", hoverPlans, { hovers: hoverByFile.get(name) ?? [] }]] : []),
    ]) {
      const inputs = { normalized: digest(canonicalRecord({ name, source: file.hash, ...fields })) };
      target.set(name, { inputs, prepared: partitions ? await partitions.prepare(kind, inputs) : null });
    }
  }
  const missingHover = new Set(
    missingFiles
      .filter(([name]) => hovers && hoverPlans.get(name).prepared?.status !== "hit")
      .map(([name]) => name),
  );
  stage("source-partition-plan", { files: orderedFiles.length, missing: missingFiles.length });
  /* 悬停里的代码块是这一段里**条数最多**的展示产物（实测七万多个小片段，占全部高亮产物
     的大头），原本在逐文件的循环里逐个 await —— 池里只有一条线程在算，其余全闲着，于是
     这一段几乎全在等单核。先按键去重、整批取回来，循环里只剩同步查表。
     键仍是「语言 + 文本」：产物只取决于这两者（CAS 节点的参数就是这两样），所以取值与
     逐个算的逐字节一致。去重后每个键只算一次，比原来那套 4096 条 LRU 还少算 ——
     后者淘汰之后同一个键会重算。 */
  const hoverKeys = new Map();
  for (const [name, records] of hoverByFile)
    if (missingHover.has(name))
      for (const record of records)
        for (const block of hoverCodeBlocks(record.markdown))
          hoverKeys.set(block.language + ":" + block.text, [name, block]);
  const hoverDisplay = new Map(
    await mapPool([...hoverKeys], ioConcurrency(), async ([key, [name, block]]) => {
      const compute = async () =>
        graph.put("hover-code", {
          // The owned hover partition already certifies and stores the entire
          // display. A second loose token node would retain the same tiny block
          // and its receipt separately for every distinct hover.
          code: partitions
            ? await readerCodePool.tokenize(block.language, block.text)
            : await sourceCodeArtifact(graph.store.root, name, block.text, { language: block.language }),
        });
      const ref = partitions
        ? await partitions.partition(
            "hover-display",
            { normalized: digest(canonical([CODE_TOKEN_KEY, block.language, block.text])) },
            compute,
          )
        : await compute();
      return [key, ref];
    }),
  );
  const displayHover = (name, block) => prebuiltDisplay(hoverDisplay, name, block.text, block.language);
  stage("hover-display", { uniqueBlocks: hoverKeys.size });
  let completedFiles = 0,
    sourceDisplayFiles = 0,
    sourceDisplayWorkMs = 0;
  const fileEntries = await mapPool(orderedFiles, ioConcurrency(), async ([name, file]) => {
    const compute = async () => {
      const bytes = sourceBytes.get(name);
      const part = async (kind, plans, run) => {
        const plan = plans.get(name);
        return partitions ? partitions.partition(kind, plan.inputs, run, plan.prepared) : run();
      };
      const sourcePart = await part("source-content", contentPlans, async () => {
        const windows = [];
        // File admission bounds how many complete display artifacts coexist.
        // The existing token pool still controls parallel TextMate execution.
        const displayStarted = performance.now();
        const code = await sourceCodeArtifact(graph.store.root, name, file.text, {
          language: displayLanguage(name, file),
        });
        sourceDisplayWorkMs += performance.now() - displayStarted;
        sourceDisplayFiles++;
        let start = 0,
          maxColumn = 1,
          newlines = 0,
          cursor;
        for (let bucket = 0; start < bytes.length || (bucket === 0 && !bytes.length); bucket++) {
          const positioned = navigationSourceWindow(bytes, bucket, start, cursor);
          const { end, text } = positioned;
          newlines |= sourceWindowNewlines(text, cursor?.afterCR, end === bytes.length);
          const { line, column } = sourceWindowDisplayOrigin(
            { start, text, geometry: positioned.geometry },
            file.text.startsWith("\uFEFF"),
          );
          cursor = positioned.next;
          maxColumn = Math.max(maxColumn, sourceWindowMaxColumn(text, positioned.geometry));
          windows.push([
            String(bucket),
            await graph.put("window", {
              start,
              end,
              line,
              column,
              geometry: positioned.geometry,
              text,
              code: codeArtifactWindow(code, text, line, column),
            }),
          ]);
          start = end;
        }
        const windowTable = await graph.table(windows, { resources: true, partitions });
        const metadata = await graph.table([
          ["bytes", bytes.length],
          ["language", code.language],
          [
            "geometry",
            {
              abi: SOURCE_POSITION_ABI,
              lines: cursor.lineNumber,
              lastColumn: cursor.column,
              maxColumn,
              newlines,
              windows: cursor.windows,
            },
          ],
        ]);
        return graph.table(
          [
            ["metadata", metadata],
            ["windows", windowTable],
          ],
          { resources: true },
        );
      });
      const sourceTable = await graph.read(sourcePart);
      if (
        sourceTable.kind !== "table" ||
        sourceTable.resources !== true ||
        canonical(sourceTable.entries?.map(([key]) => key)) !== canonical(["metadata", "windows"])
      )
        throw Error("invalid source-content partition");
      const sourceParts = Object.fromEntries(sourceTable.entries),
        sourceMetadata = await graph.read(sourceParts.metadata);
      if (
        sourceMetadata.kind !== "table" ||
        sourceMetadata.resources ||
        canonical(sourceMetadata.entries?.map(([key]) => key)) !==
          canonical(["bytes", "geometry", "language"])
      )
        throw Error("invalid source-content metadata");
      const sourceInfo = Object.fromEntries(sourceMetadata.entries),
        windowTable = sourceParts.windows;
      if (
        sourceInfo.bytes !== bytes.length ||
        typeof sourceInfo.language !== "string" ||
        !sourceInfo.language
      )
        throw Error("source-content identity differs");
      const occurrencePart = await part("occurrence-content", occurrencePlans, async () => {
        const { occurrenceWindow, grouped } = partitionOccurrences(name, byFile.get(name) ?? []);
        const groups = [];
        for (const [bucket, items] of grouped) {
          const encode = () => graph.put("occurrences", { items });
          const ref = partitions
            ? await partitions.partition(
                "occurrence-bucket",
                { normalized: digest(canonicalRecord({ name, bucket, items })) },
                encode,
              )
            : await encode();
          groups.push([bucket, ref]);
        }
        const records = await graph.table(groups, { resources: true, partitions }),
          metadata = await graph.table([["occurrenceWindow", occurrenceWindow]]);
        return graph.table(
          [
            ["metadata", metadata],
            ["records", records],
          ],
          { resources: true },
        );
      });
      const occurrenceBody = await graph.read(occurrencePart);
      if (
        occurrenceBody.kind !== "table" ||
        occurrenceBody.resources !== true ||
        canonical(occurrenceBody.entries?.map(([key]) => key)) !== canonical(["metadata", "records"])
      )
        throw Error("invalid occurrence-content partition");
      const occurrenceParts = Object.fromEntries(occurrenceBody.entries),
        occurrenceMetadata = await graph.read(occurrenceParts.metadata);
      if (
        occurrenceMetadata.kind !== "table" ||
        occurrenceMetadata.resources ||
        canonical(occurrenceMetadata.entries?.map(([key]) => key)) !== canonical(["occurrenceWindow"])
      )
        throw Error("invalid occurrence-content metadata");
      const { occurrenceWindow } = Object.fromEntries(occurrenceMetadata.entries),
        occurrenceTable = occurrenceParts.records;
      if (!Number.isSafeInteger(occurrenceWindow) || occurrenceWindow < 1)
        throw Error("invalid occurrence-content window");
      const hoverTable = hovers
        ? await part("hover-content", hoverPlans, async () => {
            const records = (hoverByFile.get(name) ?? []).map((hover) => {
              const blocks = [];
              for (const block of hoverCodeBlocks(hover.markdown))
                blocks.push({
                  text: block.text,
                  fenceLanguage: block.fenceLanguage,
                  codeRef: displayHover(name, block),
                });
              return { ...hover, ...(blocks.length ? { blocks } : {}) };
            });
            const { window, groups } = partitionHovers(name, records);
            const hoverPages = [];
            for (const [bucket, items] of groups) {
              const encode = () => graph.put("hovers", { items }, hoverCodeRefs(items));
              const ref = partitions
                ? await partitions.partition(
                    "hover-bucket",
                    { normalized: digest(canonicalRecord({ name, bucket, items })) },
                    encode,
                  )
                : await encode();
              hoverPages.push([String(bucket), ref]);
            }
            const table = await graph.table(hoverPages, { resources: true, partitions });
            if (window === 512) return table;
            const root = await graph.read(table);
            return graph.put("table", { ...root, hoverWindow: window }, root.refs);
          })
        : null;
      return graph.put(
        "file",
        {
          path: name,
          hash: file.hash,
          language: file.language ?? sourceInfo.language,
          bytes: bytes.length,
          sourceGeometry: sourceInfo.geometry,
          windowDisplayKey: SOURCE_WINDOW_DISPLAY_KEY,
          ...(file.semanticScope ? { semanticScope: file.semanticScope } : {}),
          ...(occurrenceWindow !== OCCURRENCE_WINDOW ? { occurrenceWindow } : {}),
          windows: windowTable,
          occurrences: occurrenceTable,
          ...(hoverTable ? { hovers: hoverTable } : {}),
        },
        [windowTable, occurrenceTable, ...(hoverTable ? [hoverTable] : [])],
      );
    };
    const plan = filePlans.get(name);
    const ref = partitions
      ? await partitions.partition("source-file", plan.inputs, compute, plan.prepared)
      : await compute();
    filePlans.delete(name);
    onProgress({ file: name, completed: ++completedFiles, files: sourceBytes.size });
    return [name, ref];
  });
  stage("source-partition-assembly", {
    files: fileEntries.length,
    computed: missingFiles.length,
    sourceDisplayFiles,
    sourceDisplayWorkMs,
  });
  return graph.table(fileEntries, { resources: true, partitions });
}
