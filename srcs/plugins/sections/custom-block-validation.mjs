/** Syntax and model checks shared by preflight and reader lowering; no HTML or layout. */
import { visit } from "unist-util-visit";
import { scanRenderedMarkdownFences } from "../../scripts/authoring/comments/rendered-fence-inventory.mjs";
const authorFences = new WeakMap();
/** Capture the actual author syntax once, before lowering mutates code nodes.
 * No data-file flag can certify a fence inventory. Standalone callers retain
 * their lexical boundary when they do not supply the compiler syntax lease. */
export function bindAuthorFenceInventory(file, source, tree, onWork) {
  const fences = scanRenderedMarkdownFences(source, tree, { onWork });
  authorFences.set(file, {
    source,
    fences: Object.freeze(
      fences.map(({ lang, closed, line, marker, markerLength }) =>
        Object.freeze({ lang, closed, line, marker, markerLength }),
      ),
    ),
  });
  return fences;
}
import { AnalyticSyntaxError } from "../figures/metrics/analytic-domain.mjs";
import { DiagramSyntaxError } from "../figures/relations/diagram-model.mjs";
import { ChainSyntaxError } from "../figures/relations/chain-model.mjs";
import { CallchainSyntaxError } from "../figures/relations/callchain.mjs";
import { GaugeSyntaxError } from "../figures/metrics/gauge.mjs";
import { FiletreeSyntaxError } from "../figures/structure/filetree-model.mjs";
import { domainExtensions, validateDomainSyntax } from "../../compiler/document/domain/domain-adapters.mjs";
import { mediaFences, parseMediaFence } from "../markdown/media-fence.mjs";
import { ACTIVE_DSL_FENCES } from "./custom-block-fences.mjs";
export { ACTIVE_DSL_FENCES } from "./custom-block-fences.mjs";

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function dslLineFromError(error) {
  if (
    error instanceof AnalyticSyntaxError ||
    error instanceof DiagramSyntaxError ||
    error instanceof ChainSyntaxError ||
    error instanceof CallchainSyntaxError ||
    error instanceof GaugeSyntaxError ||
    error instanceof FiletreeSyntaxError
  )
    return error.dslLine;
  const match = /第\s*(\d+)\s*行/u.exec(errorMessage(error));
  return match ? Number(match[1]) : 1;
}

export function createDslBuildError(node, file, lang, error) {
  const fenceLine = node?.position?.start?.line ?? 1;
  const dslLine = dslLineFromError(error);
  const absoluteLine = fenceLine + dslLine;
  const where = file?.path ? `${file.path}:` : "";
  return new Error(
    `${where}${absoluteLine}: ${lang}: ${errorMessage(error)} ` +
      `[fence 起始行 ${fenceLine}，DSL 第 ${dslLine} 行]`,
    { cause: error instanceof Error ? error : undefined },
  );
}

export function throwDslBuildError(node, file, lang, error) {
  throw createDslBuildError(node, file, lang, error);
}

const ALL_DSL_FENCES = ACTIVE_DSL_FENCES;

/** Check adjacency before structural fences are lowered into headings. */
export function assertContextSourceNode(node) {
  if (!node?.data?.reviewDiff && (node?.type !== "code" || !node.lang || ACTIVE_DSL_FENCES.has(node.lang)))
    throw new Error("context 后必须紧跟一个带语言名的源码围栏");
}

function escapedRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function assertDslFencesClosed(file) {
  if (file?.value === undefined || file?.value === null) return;
  const captured = authorFences.get(file);
  if (captured && captured.source === String(file.value)) {
    const fence = captured.fences.find((item) => ALL_DSL_FENCES.has(item.lang) && !item.closed);
    if (fence) {
      const where = file?.path ? `${file.path}:` : "";
      throw new Error(
        `${where}${fence.line}: ${fence.lang}: 定制 DSL fence 未闭合；` +
          `需要使用不少于 ${fence.markerLength} 个 ${fence.marker} 结束该块`,
      );
    }
    return;
  }
  const lines = String(file.value).split(/\r?\n/u);
  let fence = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (fence) {
      const marker = escapedRegex(fence.marker);
      const close = new RegExp(`^ {0,3}${marker}{${fence.length},}[ \\t]*$`, "u");
      if (close.test(line)) fence = null;
      continue;
    }
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!match) continue;
    const markerRun = match[1];
    const rest = match[2];
    if (markerRun[0] === "`" && rest.includes("`")) continue;
    const lang = /^([^\s]+)/u.exec(rest.trim())?.[1] ?? "";
    fence = {
      marker: markerRun[0],
      length: markerRun.length,
      lang,
      startLine: index + 1,
      custom: ALL_DSL_FENCES.has(lang),
    };
  }
  if (fence?.custom) {
    const where = file?.path ? `${file.path}:` : "";
    throw new Error(
      `${where}${fence.startLine}: ${fence.lang}: 定制 DSL fence 未闭合；` +
        `需要使用不少于 ${fence.length} 个 ${fence.marker} 结束该块`,
    );
  }
}

const FENCE_LEAK_RE = new RegExp(
  "(?:`{3,}|~{3,})[ \\t]*(" + [...ALL_DSL_FENCES].map(escapedRegex).join("|") + ")\\b",
  "u",
);

export function assertNoFenceLeak(tree, file) {
  visit(tree, "text", (node) => {
    const m = FENCE_LEAK_RE.exec(node.value);
    if (!m) return;
    const line = node.position?.start?.line;
    const where = file?.path ? `${file.path}${line ? `:${line}` : ""}: ` : "";
    throw new Error(
      `${where}定制块 \`\`\`${m[1]} 没被解析成代码块,整块漏成了正文。\n` +
        "  原因:反引号 fence 的 info string(``` 后那行标题)里不能出现反引号。\n" +
        "  改法:把标题里的 `xxx` 去掉反引号即可。",
    );
  });
}

export function collectCustomBlockDiagnostics(tree, file) {
  const diagnostics = [];
  const record = (error) => diagnostics.push(errorMessage(error));
  // Validation never lowers models, measures layout or resets rendering IDs.

  try {
    assertDslFencesClosed(file);
  } catch (error) {
    record(error);
  }

  visit(tree, "text", (node) => {
    const match = FENCE_LEAK_RE.exec(node.value);
    if (!match) return;
    const line = node.position?.start?.line;
    const where = file?.path ? `${file.path}${line ? `:${line}` : ""}: ` : "";
    record(
      new Error(
        `${where}定制块 \`\`\`${match[1]} 没被解析成代码块,整块漏成了正文。 ` +
          "原因:反引号 fence 的 info string(``` 后那行标题)里不能出现反引号；" +
          "请去掉标题中的反引号。",
      ),
    );
  });

  const inspectContexts = (parent) => {
    if (!Array.isArray(parent?.children)) return;
    for (let index = 0; index < parent.children.length; index += 1) {
      const node = parent.children[index];
      if (node?.type === "code" && node.lang === "context") {
        const sourceNode = parent.children[index + 1];
        try {
          assertContextSourceNode(sourceNode);
          // Review context was already checked against its exact diff/source
          // model by remarkReviewContext. Re-parsing without those references
          // would reject historical three-phase review reports incorrectly.
          if (!node.data?.reviewContext)
            domainExtensions.get("context").parse({
              dialect: "context",
              body: node.value,
              meta: node.meta ?? "",
              review: null,
              sourceBinding: node.data?.sourceBinding,
            });
        } catch (error) {
          record(createDslBuildError(node, file, "context", error));
        }
      }
      inspectContexts(node);
    }
  };
  inspectContexts(tree);

  visit(tree, "code", (node) => {
    if (node.lang === "context") return;
    try {
      if (mediaFences.includes(node.lang)) {
        parseMediaFence(node.value, node.lang);
        return;
      }
      if (!domainExtensions.has(node.lang)) return;
      if (!validateDomainSyntax(node.lang, node.value, (node.meta ?? "").trim()))
        throw new Error(`缺少 ${node.lang} 的领域解析器`);
    } catch (error) {
      record(createDslBuildError(node, file, node.lang, error));
    }
  });

  return [...new Set(diagnostics)];
}
