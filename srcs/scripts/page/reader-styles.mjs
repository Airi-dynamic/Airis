import { fileURLToPath } from "node:url";

export const readerStyleEntry = fileURLToPath(new URL("../../src/styles/reader.css", import.meta.url));

/** The compiler and standalone adapter share the exact ordered import grammar.
 *
 *  只放行本地 `./x.css` 一层 @import —— 两个消费者都是「照单读文件再拼」，
 *  不解析嵌套。注释允许保留：它是唯一的说明位置，且已被浏览器与拼接双方忽略。 */
export function readerStyleImports(entry) {
  const files = [...entry.matchAll(/^@import\s+["']\.\/([^"']+)["'];\s*$/gmu)].map((match) => match[1]);
  const rest = entry.replace(/^@import[^\n]+\n?/gmu, "").replace(/\/\*[\s\S]*?\*\//gu, "");
  if (!files.length || rest.trim()) {
    throw new Error("reader.css must contain only local @import entries and comments");
  }
  return files;
}
