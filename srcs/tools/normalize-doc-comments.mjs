#!/usr/bin/env node
/** Explicit mechanical migration, distinct from the retired explanation generator. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanEditableMarkdownFences } from "./markdown-fences.mjs";
import {
  normalizeTrailingComments,
  analyzeCodeBlock,
} from "../scripts/authoring/comments/code-annotations.mjs";
import { commentSyntax } from "../scripts/authoring/comments/code-comment-syntax.mjs";
import { implicitSourceUnits } from "../compiler/source/bindings/source-implicit.mjs";
import { formatFence } from "../render/code/comment-format.mjs";

export function normalizeMarkdownComments(markdown, { legacyOnly = false } = {}) {
  const lines = markdown.split("\n"),
    unresolved = [],
    changes = [];
  const bound = new Set(
    implicitSourceUnits(markdown).flatMap((unit) => (unit.excerpt ? [unit.excerpt.position.start.line] : [])),
  );
  for (const fence of scanEditableMarkdownFences(markdown).reverse()) {
    if (!fence.closed || !commentSyntax(fence.lang) || bound.has(fence.line)) continue;
    const text = lines.slice(fence.line, fence.end - 1).join("\n");
    let meta = fence.meta;
    // Some old teaching trees/logs used #@ without declaring doc-comments, often together
    // with an output exemption. Infer only a lexically proven legacy marker, never a quoted
    // string, URL, heredoc or native source-context annotation.
    if (!meta.split(/\s/u).includes("doc-comments") && /(?:#@|\/\/@|<!--@)/u.test(text)) {
      const inferred = analyzeCodeBlock({ text, language: fence.lang, meta: `${meta} doc-comments`.trim() });
      if (
        inferred.annotations.some((item) =>
          /^(?:#@|\/\/@|<!--@)/u.test(text.split("\n")[item.line].slice(item.start)),
        )
      )
        meta = `${meta} doc-comments`.trim();
    }
    if (legacyOnly && (!meta.split(/\s/u).includes("doc-comments") || !/(?:#@|\/\/@|<!--@)/u.test(text)))
      continue;
    const next = normalizeTrailingComments({
      text,
      language: commentSyntax(fence.lang).canonical,
      meta,
    });
    unresolved.push(...next.unresolved.map((reason) => ({ line: fence.line, reason })));
    if (!next.changed && meta === fence.meta) continue;
    const info = [fence.lang, next.meta].filter(Boolean).join(" ");
    const value = formatFence(next.text, info);
    if (value === text && next.meta === fence.meta) continue;
    lines.splice(fence.line, fence.end - fence.line - 1, ...value.split("\n"));
    lines[fence.line - 1] =
      lines[fence.line - 1].slice(0, lines[fence.line - 1].indexOf(fence.marker.repeat(fence.markerLength))) +
      fence.marker.repeat(fence.markerLength) +
      info;
    changes.push({
      line: fence.line,
      language: fence.lang,
      uncovered: analyzeCodeBlock({ text: value, language: fence.lang, meta: next.meta }).uncovered.length,
    });
  }
  return { text: lines.join("\n"), changes, unresolved };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    write = args.includes("--write");
  const legacyOnly = args.includes("--legacy-only");
  const targets = args.filter((arg) => !["--write", "--legacy-only"].includes(arg));
  if (!targets.length || targets.some((arg) => arg.startsWith("--")))
    throw Error("usage: normalize-doc-comments.mjs [--write] <file|directory>...");
  const walk = (target) =>
    fs.lstatSync(target).isDirectory()
      ? fs
          .readdirSync(target)
          .filter((name) => !name.startsWith("."))
          .flatMap((name) => walk(path.join(target, name)))
      : target.endsWith(".md") && !fs.lstatSync(target).isSymbolicLink()
        ? [target]
        : [];
  const report = [];
  for (const name of targets.flatMap(walk)) {
    const before = fs.readFileSync(name, "utf8"),
      result = normalizeMarkdownComments(before, { legacyOnly });
    if (result.changes.length || result.unresolved.length)
      report.push({ file: name, changes: result.changes, unresolved: result.unresolved });
    if (write && result.text !== before) {
      if (fs.readFileSync(name, "utf8") !== before) throw Error(`concurrent edit: ${name}`);
      fs.writeFileSync(name, result.text);
    }
  }
  console.log(JSON.stringify({ write, files: report.length, report }, null, 2));
}
