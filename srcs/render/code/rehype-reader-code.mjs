import { lexicalTransformer } from "./code-lexical.mjs";
import { createHighlighter } from "shiki";
import rehypeShikiFromHighlighter from "@shikijs/rehype/core";
import { shikiThemes, shikiDefaultColor, shikiTokenization } from "../../shiki-config.mjs";
import { createReaderRegexEngine } from "./shiki-engine.mjs";
import { attachCodeArtifacts } from "../../scripts/authoring/comments/code-artifact.mjs";
import {
  customLanguageNames,
  languageLoadTarget,
  closeReaderLanguageLoading,
} from "../../scripts/authoring/comments/code-language-registry.mjs";
import { analyzeCodeDisplay } from "../../scripts/authoring/comments/code-annotation-model.mjs";

const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""));
function restoreDocAnnotations(code, analysis) {
  if (!analysis?.annotations?.length) return;
  const lines =
    code.children?.filter(
      (node) =>
        node.type === "element" &&
        (node.properties?.class === "line" || node.properties?.className?.includes?.("line")),
    ) ?? [];
  const display = analysis.displayText.split("\n");
  const byLine = new Map();
  for (const annotation of analysis.annotations) {
    const values = byLine.get(annotation.line) ?? [];
    values.push(annotation);
    byLine.set(annotation.line, values);
  }
  for (const [lineNumber, annotations] of byLine) {
    const line = lines[lineNumber];
    if (!line) continue;
    const tokens = [];
    let offset = 0;
    for (const child of line.children ?? []) {
      const value = textOf(child);
      tokens.push({ child, value, start: offset, end: offset + value.length });
      offset += value.length;
    }
    const children = [];
    const appendRange = (start, end) => {
      for (const token of tokens) {
        const left = Math.max(start, token.start),
          right = Math.min(end, token.end);
        if (left >= right) continue;
        const value = token.value.slice(left - token.start, right - token.start);
        if (token.child.type === "text") children.push({ type: "text", value });
        else children.push({ ...token.child, children: [{ type: "text", value }] });
      }
    };
    let cursor = 0;
    for (const annotation of annotations.sort((a, b) => a.start - b.start)) {
      appendRange(cursor, annotation.start);
      children.push({
        type: "element",
        tagName: "span",
        properties: {
          style: "--shiki-instrument-light:#008000;--shiki-instrument-dark:#6A9955",
          className: ["airi-doc-comment"],
          dataAiriTokenType: 1,
        },
        children: [{ type: "text", value: display[lineNumber].slice(annotation.start, annotation.end) }],
      });
      cursor = annotation.end;
    }
    appendRange(cursor, display[lineNumber].length);
    line.children = children;
  }
}

let runtime;
/**
 * 一个可独立使用的运行时：自己的 Oniguruma WASM 实例、自己的高亮器、自己的正则命中缓存。
 *
 * 之所以要是「一个」而不是「单例」：`engine.clear()` + `loadLanguage()` + `codeToHast()`
 * 这一段不可重入 —— 高亮器的语言表与引擎的缓存都是实例状态，两个 tokenization 交错执行
 * 会互相清掉对方的状态。所以要并发就得有多个实例，而不是给同一个实例加锁。
 */
export const createReaderCodeRuntime = () =>
  createReaderRegexEngine().then(async (engine) => {
    const highlighter = closeReaderLanguageLoading(
      await createHighlighter({ langs: [], themes: Object.values(shikiThemes), engine }),
    );
    await highlighter.loadLanguage(...customLanguageNames.map(languageLoadTarget));
    return { engine, highlighter };
  });

/** 渲染路径（rehype 插件、评审高亮、测试）沿用单运行时：那里是串行的，多开只是白占内存。 */
export const getReaderCodeRuntime = () => (runtime ??= createReaderCodeRuntime());

/**
 * 并发要的**不是**在这里排队等实例，而是把整段计算搬到别的线程 —— 见
 * `compiler/renderer/code/code-display-pool.mjs`。曾经这里有一个「借出即独占」的运行时池，实测下来
 * 不只是安慰剂，而是负收益：`codeToHast` 整段同步执行，64 个片段、16 个独立运行时一起发
 * 比串行**慢 4 倍**（0.26×）。所以这里只留上面两个入口。
 */

/** Astro and standalone CLI share actual highlighting, not just a palette list. */
export default function rehypeReaderCode({ blockCache, blockPool, ...options } = {}) {
  for (const name of Object.keys(shikiTokenization))
    if (options[name] !== undefined && options[name] !== 0)
      throw Error(`partial highlighting is not a compiler result: ${name}`);
  let handler;
  const highlight = async (tree) => {
    if (!handler) {
      const { engine, highlighter } = await getReaderCodeRuntime();
      if (options.langs?.length) await highlighter.loadLanguage(...options.langs.map(languageLoadTarget));
      handler = rehypeShikiFromHighlighter.call(this, highlighter, {
        themes: shikiThemes,
        defaultColor: shikiDefaultColor,
        defaultLanguage: "plaintext",
        fallbackLanguage: "plaintext",
        lazy: true,
        ...options,
        ...shikiTokenization,
        includeExplanation: "scopeName",
        transformers: [
          lexicalTransformer,
          {
            name: "reader-code",
            preprocess(code) {
              engine.clear();
              const meta = this.options.meta?.__raw ?? "";
              if (!String(meta).split(/\s+/u).includes("doc-comments")) return code;
              const analysis = analyzeCodeDisplay({ text: code, language: this.options.lang, meta });
              this.options.meta.__airiDocAnalysis = analysis;
              const lines = code.split("\n");
              for (const { line, start, end } of analysis.annotations)
                lines[line] = lines[line].slice(0, start) + " ".repeat(end - start) + lines[line].slice(end);
              return lines.join("\n");
            },
            code(node) {
              restoreDocAnnotations(node, this.options.meta?.__airiDocAnalysis);
            },
            pre(node) {
              node.properties.class = String(node.properties.class ?? "").replace(/shiki/g, "astro-code");
              node.properties.dataLanguage = this.options.lang;
              if (this.options.meta?.__raw) node.properties.dataCodeMeta = this.options.meta.__raw;
              node.properties.style = String(node.properties.style ?? "") + "; overflow-x: auto;";
            },
          },
          ...(options.transformers ?? []),
        ],
      });
    }
    await handler(tree);
    attachCodeArtifacts(tree);
    return tree;
  };
  return async (tree) => {
    if (!blockCache) return highlight(tree);
    if (options.inline || options.transformers?.length || options.parseMetaString)
      throw Error("block caching requires context-independent code transforms");
    const pending = [tree];
    const blocks = [];
    while (pending.length) {
      const parent = pending.pop();
      for (let i = 0; i < (parent.children?.length ?? 0); i++) {
        const child = parent.children[i];
        if (child.type === "element" && child.tagName === "pre" && child.children[0]?.tagName === "code") {
          blocks.push({ parent, index: i, child });
        } else if (child.children) pending.push(child);
      }
    }
    let next = 0;
    const processBlock = async () => {
      while (next < blocks.length) {
        const { parent, index, child } = blocks[next++];
        const input = JSON.parse(
          JSON.stringify(child, (key, value) => (key === "position" ? undefined : value)),
        );
        parent.children[index] = structuredClone(
          await blockCache({ node: input, options }, async () => {
            if (blockPool) return blockPool.highlight(input);
            const isolated = { type: "root", children: [input] };
            await highlight(isolated);
            return isolated.children[0];
          }),
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(blocks.length, blockPool?.concurrency ?? 1) }, processBlock),
    );
  };
}
