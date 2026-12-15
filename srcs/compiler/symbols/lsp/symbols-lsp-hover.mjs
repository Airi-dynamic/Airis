/** Format all LSP Hover.contents variants. No semantic content is synthesized. */
export function lspHoverMarkdown(value) {
  const content = value && Object.hasOwn(value, "contents") ? value.contents : value;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(lspHoverMarkdown).filter(Boolean).join("\n\n");
  if (!content || typeof content.value !== "string") return "";
  if (content.kind === "markdown") return content.value;
  if (content.kind === "plaintext") return codeBlock("", content.value);
  if (typeof content.language === "string") return codeBlock(content.language, content.value);
  return "";
}
function codeBlock(language, text) {
  if (!text.trim()) return "";
  const fence = "`".repeat(Math.max(3, ...(text.match(/`+/gu) ?? []).map((run) => run.length + 1)));
  const hint = /^[\w+.-]*$/u.test(language) ? language : "";
  return `${fence}${hint}\n${text}\n${fence}`;
}
