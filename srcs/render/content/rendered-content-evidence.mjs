/** Producer evidence over exactly rendered bytes, not a claim about source semantics. */
const blockquote = /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi;
const legacy = /<p\b[^>]*>\s*(?:阅读坐标|代码上下文)：\s*<\/p>/i;
const context = /<section\b[^>]*class=["'][^"']*\bsource-context\b[^"']*["'][^>]*>/gi;
const error = /<pre\s+class=["'][^"']*\bcustom-block-error\b[^"']*["']/i;
export function renderedContentEvidence(html) {
  return {
    contexts:
      [...html.matchAll(blockquote)].filter((match) => legacy.test(match[1])).length +
      [...html.matchAll(context)].length,
    errors: error.test(html),
    code: html.includes("data-code-artifact"),
    diagram: html.includes('class="custom-block diagram dg '),
  };
}
