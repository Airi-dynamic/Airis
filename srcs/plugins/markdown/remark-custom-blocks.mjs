import { renderAnalyticModel } from "../figures/metrics/analytic-render.mjs";
import { inlineAppIdentity, renderInlineAppModel } from "../inline-app/inline-app-render.mjs";
/**
 * remark-custom-blocks —— 定制超文本语法的统一 remark 分派器。
 *
 * 在 remark AST 层把注册过的 info-string fenced code 块替换为组件 HTML；
 * 解析、语义校验和渲染由各 DSL 的正式实现负责，禁止在分派层保留迁移兜底。
 *
 * ── 语法设计（各图表共用一套行内标记）─────────────────────────────
 * 源码层完全不手写制表符连线：树形层级用严格的 2 空格缩进表达，
 * 连线 / 对齐 / 折叠全部由渲染层负责。每行 = 一个节点 / 事件，可带：
 *
 *   @路标         @L823-825（行号）/ @file.cpp:L841（文件+行号）/ @file.cpp（文件）
 *   => 结果       执行结果 / 返回值 / 分支走向
 *   // 注释       行尾注释（树形 DSL 常显；源码位置由图块按钮控制）
 *   行首 "! "     重点行（整行高亮）
 *   行首 "> "     自然语言说明节点（非代码，sans 字体）
 *   行首 "? "     条件 / 分支节点（callchain 用，菱形前缀）
 *
 * 每个图块的标题本身就是符号说明开关；折叠时不再额外占一行图例空间。
 * 用法示例见 make help TOPIC=dsl DSL=details。
 */
import { visit } from "unist-util-visit";
import {
  assertDslFencesClosed,
  assertNoFenceLeak,
  createDslBuildError,
  throwDslBuildError,
} from "../sections/custom-block-validation.mjs";
import { renderDiagramModel } from "../figures/relations/diagram.mjs";
import { renderChainModel } from "../figures/relations/chain.mjs";
import { renderGmatrixModel } from "../figures/structure/gmatrix.mjs";
import { bindContextBlocks } from "../sections/context.mjs";
import { instantiateWebIdentities } from "../../compiler/kernel/web-identity.ts";
import { withDslSequenceScope, nextDslSequence } from "../dsl/syntax/dsl-sequences.mjs";
import { blockHeaderHtml, renderProseGroup } from "../dsl/presentation/dsl-rendering.mjs";
import { renderCallchainModel, renderFiletreeModel } from "../figures/structure/tree-render.mjs";
import { renderOwnershipModel } from "../figures/relations/ownership-render.mjs";
import { renderSwimlaneModel } from "../figures/relations/swimlane-render.mjs";
import { renderTimelineModel } from "../figures/time/timeline-render.mjs";
import { renderBytelayoutModel } from "../figures/structure/bytelayout-render.mjs";
import { renderMatrixModel } from "../figures/structure/matrix-render.mjs";
import { renderGaugeModel } from "../figures/metrics/gauge-render.mjs";
import { prepareDomainModels } from "../../compiler/document/domain/domain.mjs";
import { prepareWebUnits } from "../../compiler/article/units/web-units.mjs";
import { immutableSyntaxOrigin } from "../../compiler/document/syntax/syntax-observation.mjs";
import {
  createDocumentUnitExecution,
  documentUnitMembers,
  releaseDocumentUnitExecution,
} from "../../compiler/article/units/document-units.mjs";
import { domainExtensions } from "../../compiler/document/domain/domain-adapters.mjs";
import { unitTicket, unitDirectoryFallback } from "../../compiler/article/units/unit-reference.mjs";
import { readUnitCompileScope } from "../../compiler/kernel/unit-plan-runtime.mjs";
import {
  markdownUnitKinds,
  markdownUnitDependencies,
} from "../../compiler/document/syntax/markdown-unit-contract.mjs";
export { parseMatrix } from "../figures/structure/matrix-render.mjs";

const MODEL_RENDERERS = {
  gantt: renderAnalyticModel,
  quadrant: renderAnalyticModel,
  eventmodel: renderAnalyticModel,
  intervals: renderAnalyticModel,
  fishbone: renderAnalyticModel,
  structure: renderAnalyticModel,
  "inline-app": renderInlineAppModel,
  table: renderMatrixModel,
  ownership: renderOwnershipModel,
  scale: renderGaugeModel,
  mathmatrix: (model) => renderGmatrixModel(model, { blockHeaderHtml, renderProseGroup }),
  calltree: renderCallchainModel,
  filetree: renderFiletreeModel,
  diagram: renderDiagramModel,
  flow: renderChainModel,
  bytelayout: renderBytelayoutModel,
  chronology: renderTimelineModel,
  sequence: renderSwimlaneModel,
};

export default function remarkCustomBlocks(options = null) {
  const lower = (tree, file, unitExecution = null) =>
    withDslSequenceScope(
      () => {
        // Context and visual DSLs share this document's presentation namespace.
        assertDslFencesClosed(file);
        // Certified references have already passed text/fence admission. Keep
        // them opaque before any later visitor can expand their descendants.
        for (const node of tree.children ?? [])
          if (
            (markdownUnitKinds.includes(node.type) ||
              (node.type === "code" && !domainExtensions.has(node.lang))) &&
            unitTicket(node)?.inherited
          ) {
            node.type = "compiledUnitReference";
            delete node.children;
          }
        assertNoFenceLeak(tree, file);
        bindContextBlocks(tree, file, throwDslBuildError);
        const lowerMember = (node) => {
          const render = MODEL_RENDERERS[node.lang];
          if (!render) return;
          const ticket = unitTicket(node);
          if (ticket?.inherited) {
            for (const allocation of ticket.inherited.allocations)
              if (nextDslSequence(allocation.namespace) !== allocation.sequence)
                unitDirectoryFallback("public DSL allocation changed");
            node.type = "compiledUnitReference";
            return;
          }
          let html, web;
          try {
            const extension = domainExtensions.get(node.lang);
            if (!extension) throw new Error(`缺少 ${node.lang} 的领域解析器`);
            const model =
              node.data?.domainModel ??
              extension.parse({
                dialect: node.lang,
                body: node.value,
                meta: (node.meta ?? "").trim(),
                review: null,
              });
            if (options && node.data?.web)
              web = instantiateWebIdentities(node.data.web, (namespace, prefix) => {
                const sequence = nextDslSequence(namespace);
                ticket?.allocations.push({ namespace, prefix, sequence });
                return `${prefix}-${sequence}`;
              });
            else html = render(model);
            if (web && node.lang === "inline-app") {
              const entry = options.inlineAppArtifacts.references[inlineAppIdentity(model)];
              if (!entry) throw Error("inline-app 缺少已冻结的入口");
              // Measurement and window preparation also instantiate this unit.
              // Only the live reader may start the embedded application.
              const frame = web.children.find((child) => child.tagName === "iframe");
              frame.properties["data-inline-app-src"] = entry;
              if (options.inlineAppArtifacts.moduleEntries[entry])
                frame.properties["data-inline-app-local-module"] = true;
            }
          } catch (e) {
            throwDslBuildError(node, file, node.lang, e);
          }
          // 原地替换为 raw HTML 节点，跳过后续代码高亮
          node.type = web ? "compiledWebUnit" : "html";
          if (web) {
            node.data = { ...node.data, web };
            delete node.value;
          } else node.value = html;
          if (node.data) delete node.data.domainModel;
          delete node.lang;
        };
        if (unitExecution) {
          for (const { node, dialect } of documentUnitMembers(unitExecution, tree))
            if (dialect !== "context") lowerMember(node);
        } else visit(tree, "code", lowerMember);
      },
      { document: file?.path ?? null, initialCounts: readUnitCompileScope(file)?.counts },
    );
  // Auditing and synchronous remark callers use the same parser/model renderer
  // without persistent queries. Async stores change execution, not semantics.
  return options
    ? async (tree, file) => {
        const unitExecution = createDocumentUnitExecution(tree, file, options);
        const scoped = { ...options, unitExecution };
        try {
          if (file.data?.unitDirectory) {
            const candidates = [];
            const excerptDiagnostics = new Map();
            for (const { markdownLine, source, range } of file.data.sourceProofUnverified ?? []) {
              if (!Number.isSafeInteger(markdownLine) || typeof source !== "string") continue;
              const diagnostics = excerptDiagnostics.get(markdownLine) ?? [];
              diagnostics.push([source, range ?? ""]);
              excerptDiagnostics.set(markdownLine, diagnostics);
            }
            for (const { node, dialect, unit } of documentUnitMembers(unitExecution, tree))
              if (dialect !== "context" && dialect !== "inline-app" && unit?.kind === "block")
                candidates.push({ node });
              else if (dialect === "context" && unit?.kind === "context-source") {
                const index = tree.children.indexOf(node);
                const excerpt = tree.children[index + 1];
                if (index >= 0 && excerpt?.type === "code") {
                  const diagnostics = excerptDiagnostics.get(excerpt.position?.start.line);
                  candidates.push({ node, dependencies: diagnostics ? [excerpt, diagnostics] : excerpt });
                }
              }
            const grouped = new Set(
              (file.data.documentPlan?.compilationUnits ?? [])
                .filter((unit) => unit.kind === "context-source")
                .flatMap((unit) => unit.occurrences),
            );
            const pairedOffsets = new Set(
              (file.data.documentPlan?.units ?? [])
                .filter((unit) => grouped.has(unit.occurrence))
                .map((unit) => unit.start),
            );
            for (const node of tree.children ?? []) {
              if (
                node.type === "code" &&
                node.position &&
                !domainExtensions.has(node.lang) &&
                !pairedOffsets.has(node.position.start.offset)
              )
                candidates.push({ node });
            }
            const definitions = new Map();
            for (const node of tree.children ?? [])
              if (node.type === "definition" && !definitions.has(node.identifier))
                definitions.set(node.identifier, { url: node.url, title: node.title ?? null });
            for (const node of tree.children ?? []) {
              if (!node.position || !markdownUnitKinds.includes(node.type)) continue;
              const dependencies = markdownUnitDependencies(immutableSyntaxOrigin(node) ?? node, definitions);
              if (dependencies) candidates.push({ node, dependencies });
            }
            await file.data.unitDirectory.candidates(candidates);
          }
          await prepareDomainModels(tree, file, scoped, createDslBuildError);
          await prepareWebUnits(tree, file, scoped, createDslBuildError);
          lower(tree, file, unitExecution);
        } finally {
          releaseDocumentUnitExecution(unitExecution);
        }
      }
    : lower;
}

export { ACTIVE_DSL_FENCES, collectCustomBlockDiagnostics } from "../sections/custom-block-validation.mjs";
