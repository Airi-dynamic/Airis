import { logicalDocumentFromPage } from "../../logical/logical-document";
import { navigateToReadingAddress, setReadingProjection } from "../../reading/windows/section-folds";
import { registerDslInspectionDecoration } from "./dsl-inspection-decoration";
import { mountDslInspectionPage } from "./dsl-inspection-page";
import { dslInspectionScopeFromRoute, type DslInspectionManifest } from "./dsl-inspection-model";
import { createDslInspectionProjection } from "./dsl-inspection-projection";
import { registerReadingProjectionResolver } from "../../reading/windows/reading-projection";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
import { setBootStage, updateBootProgress } from "../../reading/boot-telemetry";
import { bootCopy } from "../../../shared/reader/boot-copy";
import { dslNames } from "../../../shared/dsl/dsl-names.mjs";

// The normal scope picker is outside the modal loader. Offer the same public
// routes while a fresh tab resolves its first projection, preserving its lane.
function inspectionStartup(manifest: DslInspectionManifest, route: string) {
  setBootStage("dsl-inspection", "准备 DSL 检查范围");
  const { types, lanes } = dslInspectionScopeFromRoute(manifest, route);
  const counts = new Map<string, number>();
  for (const group of manifest.groups) {
    if (lanes.length && !lanes.includes(group.lane)) continue;
    counts.set(group.type, (counts.get(group.type) ?? 0) + group.to - group.from);
  }
  const picker = document.createElement("details");
  picker.className = "dsl-inspection-start";
  const summary = document.createElement("summary");
  summary.textContent = "按类型直接打开检查页";
  picker.append(summary);
  for (const [type, count] of counts) {
    if (types.includes(type) || !count) continue;
    const url = new URL(route);
    url.hash = "";
    url.searchParams.set("inspection-type", type);
    const link = document.createElement("a");
    link.className = "boot-output-line";
    link.textContent = `${dslNames[type] ?? type} · ${count.toLocaleString()} 块`;
    link.href = url.href;
    picker.append(link);
  }
  if (picker.childElementCount > 1) document.getElementById("boot-progress-line")?.before(picker);
  let nextUpdate = 0;
  return {
    position(ordinal: number, rows: number) {
      // Only interval boundaries need a visit. This is a location in the
      // document, not the fraction of work completed or a time estimate.
      const now = performance.now();
      if (now < nextUpdate) return;
      nextUpdate = now + 250;
      updateBootProgress(
        `核对 DSL 折叠标题，当前阅读行 ${(ordinal + 1).toLocaleString()} / ${rows.toLocaleString()}`,
      );
    },
    finish() {
      picker.remove();
    },
  };
}

/** The native reader owns all windows and commits. The inspector supplies
 * decisions over authenticated member-owned flow, plus stateless controls in
 * the current private window. No member/DOM table grows with the document. */
export async function initDslInspectionReader() {
  const marker = document.getElementById("airi-dsl-inspection");
  if (!marker) return null;
  const source = logicalDocumentFromPage();
  if (!source?.sourceMembers) throw Error("DSL 检查产物缺少同代成员拥有目录，请重新构建");
  const lifetime = new AbortController(),
    manifest = JSON.parse(marker.textContent ?? "") as DslInspectionManifest;
  registerDslInspectionDecoration(source, lifetime.signal);
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) lifetime.abort();
    },
    { signal: lifetime.signal },
  );
  let projector!: ReturnType<typeof createDslInspectionProjection>;
  let begin!: () => void;
  const started = new Promise<void>((resolve) => (begin = resolve));
  const page = await mountDslInspectionPage({
    manifest,
    signal: lifetime.signal,
    actions: (model) => {
      projector = createDslInspectionProjection(source, model);
      return {
        async project(scope, progress, signal) {
          await started;
          signal.throwIfAborted();
          if (source.manifest.nativeWindow !== 1 || !document.querySelector("article[data-logical-window]"))
            throw Error("此产物仍使用完整正文交付；当前可检查原生交互，按块显隐需要原生逻辑窗口。");
          for (;;) {
            signal.throwIfAborted();
            const prepared = await projector.prepare(scope, progress, signal);
            prepared.validate();
            try {
              await setReadingProjection(prepared.reference, signal);
            } catch (error) {
              if (signal.aborted || !(error instanceof DOMException) || error.name !== "AbortError")
                throw error;
              // Scrolling or layout may retire a private reader preparation.
              // Keep the accepted inspection decision and prepare its current
              // request again. Scope/history/profile changes abort this signal.
              await yieldReaderTask();
              continue;
            }
            signal.throwIfAborted();
            prepared.publish();
            await prepared.remember(signal);
            return;
          }
        },
        reveal: (member, signal) =>
          navigateToReadingAddress({ kind: "source-member", ...member }, {}, signal).then(() => {}),
      };
    },
  });
  registerReadingProjectionResolver(async ({ source: readingSource, route, signal, initial }) => {
    if (readingSource.manifest.root !== source.manifest.root) return;
    const progress = page.progress(),
      scope = dslInspectionScopeFromRoute(manifest, route),
      startup = initial ? inspectionStartup(manifest, route) : undefined,
      prepared = await projector.prepare(scope, progress, signal, startup?.position).finally(startup?.finish);
    if (startup) setBootStage("reader", bootCopy.reader);
    return {
      reference: prepared.reference,
      validate() {
        if (page.progress() !== progress) throw new DOMException("检查记录已经改变", "AbortError");
        prepared.validate();
      },
      commit() {
        prepared.publish();
      },
      notify() {
        if (location.href === route) page.restoreScope(route);
        void prepared.remember(lifetime.signal).catch((error) => {
          if (!lifetime.signal.aborted) console.warn("检查范围缓存保存失败", error);
        });
      },
    };
  }, lifetime.signal);
  return {
    start() {
      begin();
      return page.ready;
    },
  };
}
