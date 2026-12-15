/** Shared source-fence classification used by the build gate and audit CLI. */
export function fenceLanguageIssue(fence, { active = new Set(), supportedCodeLanguage = () => false } = {}) {
  const lang = String(fence?.lang ?? "");
  const meta = String(fence?.meta ?? "").trim();
  if (!lang) {
    return {
      kind: "missing-language",
      severity: "warning",
      detail: "未声明代码语言：按普通文本展示，不提供语义功能",
    };
  }
  if (active.has(lang)) return null;
  if (lang === "diff" && (!meta || ["arithmetic", "semantic"].includes(meta.toLowerCase()))) return null;
  if (lang === "source" && ["before", "after"].includes(meta?.toLowerCase())) return null;
  if (["text", "plaintext"].includes(lang) && !meta) {
    return {
      kind: "ambiguous-plaintext",
      severity: "warning",
      detail: "普通文本块：不提供语言语义功能",
    };
  }
  if (!supportedCodeLanguage(lang)) {
    return {
      kind: "plaintext-fallback",
      severity: "warning",
      detail: "高亮器不支持该语言：保留原文，按普通文本展示",
    };
  }
  return null;
}
