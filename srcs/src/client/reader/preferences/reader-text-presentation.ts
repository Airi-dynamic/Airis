import { tokenizeSemanticCode } from "../../../shared/dsl/semantic-code.mjs";

/** Plain reader excerpts still distinguish source symbols from prose. */
export function appendSemanticText(element: HTMLElement, text: string) {
  for (const token of tokenizeSemanticCode(text)) {
    if (token.kind === "plain") element.append(token.value);
    else {
      const span = document.createElement("span");
      span.className = `code-sem code-sem-${token.kind}`;
      span.textContent = token.value;
      element.append(span);
    }
  }
}

/** Short reader headings retain the chapter's depth and lexical ink in every view. */
export function presentHeadingText(element: HTMLElement, text: string, depth: number) {
  element.style.color = `var(--heading-h${Math.min(6, Math.max(1, depth || 1))})`;
  element.title = text;
  appendSemanticText(element, text);
}

/** Keep authored emphasis and inline code while restoring lexical ink to prose. */
export function decorateSemanticText(element: HTMLElement) {
  const texts: Text[] = [],
    walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (!node.parentElement!.closest("code,pre,.code-sem")) texts.push(node as Text);
  for (const text of texts) {
    const span = document.createElement("span");
    appendSemanticText(span, text.data);
    if (span.querySelector(".code-sem")) text.replaceWith(...span.childNodes);
  }
}
