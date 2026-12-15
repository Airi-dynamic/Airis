import { loadPayload } from "../resources/payloads";
import {
  ARTICLE_SHELL_OPEN,
  articleShellFile,
  decodeInlinePayloadAsync,
  decodePackedPayloadAsync,
  INLINE_PAYLOAD_ENCODING,
} from "../../shared/wire/inline-payload.mjs";

type ArticleRecord = { digest?: string; encoding: string; bytes: number };

export async function readArticleShell(record: ArticleRecord, base: string, signal: AbortSignal) {
  if (record.digest === undefined) return decodeInlinePayloadAsync(record, signal);
  const { digest, bytes } = record;
  if (record.encoding !== INLINE_PAYLOAD_ENCODING || !Number.isSafeInteger(bytes) || bytes <= 0)
    throw Error("Invalid article shell");
  const url = new URL(articleShellFile(digest), base).href;
  const packed = await loadPayload(url, digest, signal, null, "parallel");
  signal.throwIfAborted();
  return decodePackedPayloadAsync(record, packed, signal);
}

/** WebKit restyles even distant sections when a new unicode-range arrives.
 * Request the heading, synopsis and disclosure glyphs while the packed tree
 * is still inert. Chromium skips most of that work through containment and
 * needs fewer subsets, so keep its direct parser path. */
export async function installArticleShell(
  article: HTMLElement,
  shell: HTMLScriptElement,
  markup: string,
  signal: AbortSignal,
) {
  if (
    navigator.vendor !== "Apple Computer, Inc." ||
    !document.fonts ||
    !markup.includes("data-rich-heading=")
  ) {
    shell.insertAdjacentHTML("beforebegin", markup);
    return;
  }
  const template = document.createElement("template");
  template.innerHTML = markup;
  const words = template.content.querySelectorAll(
    ".section-head .section-heading-main, .section-context-overview",
  );
  const glyphs = new Set(["▾", "⇧", "−"]);
  for (const node of words) for (const char of node.textContent ?? "") glyphs.add(char);
  const style = getComputedStyle(article);
  let timer = 0;
  try {
    // A slow or missing subset must not hold the reading surface hostage.
    // Native fallback and the normal font settlement pass still apply.
    await Promise.race([
      document.fonts.load(`${style.fontSize} ${style.fontFamily}`, [...glyphs].join("")),
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, 150);
      }),
    ]);
  } catch {
    // The normal layout path handles unavailable fonts.
  } finally {
    clearTimeout(timer);
  }
  signal.throwIfAborted();
  shell.before(template.content);
}

/** Materialize the article for a live comparison, retaining the original
 * snapshot bytes as the base of the next update. */
export async function expandPublishedArticle(
  html: string,
  base: string,
  signal = new AbortController().signal,
) {
  const start = html.indexOf(ARTICLE_SHELL_OPEN);
  if (start < 0 || !html.includes(" data-article-preload=")) return html;
  const from = start + ARTICLE_SHELL_OPEN.length;
  const end = html.indexOf("</script>", from);
  if (end < 0) throw Error("Unclosed article shell");
  const markup = await readArticleShell(JSON.parse(html.slice(from, end)), base, signal);
  return html.slice(0, start) + markup + html.slice(end + "</script>".length);
}
