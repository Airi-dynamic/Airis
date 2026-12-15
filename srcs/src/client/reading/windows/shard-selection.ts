import { copyReaderText, isReaderTextCopy } from "../../clipboard";
import { activeReadingSurface } from "../../reader/reader-surface";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { waitForDslLayout } from "../../dsl/dsl-lifecycle";
import { prepareDocumentVisualLayouts } from "../layout/document-visual-layout";
import { containsLayoutOwner } from "../layout/layout-participants";
import { readShardSelection } from "./shard-text";

/** Dragging past an entire window can leave empty paragraphs between the two
 * selected endpoints. Native selection protects mounted shards from eviction,
 * but cannot request the ones the viewport skipped. */
export function initShardSelection(article: HTMLElement, projectFolds?: (mirror: HTMLElement) => void) {
  let pending: AbortController | undefined;
  let ready: { current: () => boolean; value: string } | undefined;
  const notice = document.createElement("div");
  notice.className = "reader-notice reader-notice--toast reader-notice--selection";
  notice.setAttribute("role", "status");
  notice.dataset.searchIgnore = "";
  let timer = 0;
  const report = (message: string, transient = true) => {
    clearTimeout(timer);
    notice.textContent = message;
    if (!notice.isConnected) document.body.append(notice);
    if (transient) timer = window.setTimeout(() => notice.remove(), 3000);
  };
  const cancel = () => {
    pending?.abort();
    pending = undefined;
    ready = undefined;
    notice.remove();
  };
  addEventListener("pagehide", cancel);
  addEventListener("compiler:patch-committed", cancel);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel();
  });
  document.addEventListener("copy", (event) => {
    if (isReaderTextCopy()) return;
    const prepared = ready;
    cancel();
    const target = event.composedPath()[0],
      selection = getSelection();
    if (
      event.defaultPrevented ||
      activeReadingSurface() !== "document" ||
      document.getElementById("airi-logical-document") ||
      (target instanceof Element &&
        target.closest("input,textarea,select,[contenteditable=true],[data-airi-monaco]")) ||
      !selection ||
      selection.rangeCount !== 1 ||
      selection.isCollapsed
    )
      return;
    const range = selection.getRangeAt(0);
    if (!range.intersectsNode(article)) return;
    if (prepared?.current() && event.clipboardData) {
      event.preventDefault();
      event.clipboardData.setData("text/plain", prepared.value);
      report("已复制正文");
      return;
    }
    const missing = (node: HTMLElement) => !node.firstChild || node.hasAttribute("data-shard-unreachable");
    const selected = [...article.querySelectorAll<HTMLElement>("[data-shard]")].filter((node) =>
      range.intersectsNode(node),
    );
    const gaps = selected.filter(
      (node) =>
        !node.closest("[hidden],details:not([open])") &&
        (missing(node) || node.querySelector("[data-visual-layout-deferred],[data-visual-layout-pending]")),
    );
    const coversArticle = (r: Range) =>
      r.comparePoint(article, 0) === 0 && r.comparePoint(article, article.childNodes.length) === 0;
    const whole = coversArticle(range);
    if (!selected.length || (!whole && !gaps.length)) return;
    event.preventDefault();
    const operation = (pending = new AbortController()),
      { signal } = operation;
    const { startContainer, startOffset, endContainer, endOffset } = range;
    const current = () => {
      const now = selection.rangeCount === 1 && selection.getRangeAt(0);
      // Select All can end in a transient control outside the article.
      // Changing its text doesn't change the article selection.
      if (whole) return !!now && article.isConnected && coversArticle(now);
      return (
        !!now &&
        now.startContainer === startContainer &&
        now.startOffset === startOffset &&
        now.endContainer === endContainer &&
        now.endOffset === endOffset &&
        article.isConnected
      );
    };
    const check = () => {
      signal.throwIfAborted();
      if (!current()) throw Error("选区已变化，请重新复制。");
    };
    const prepare = async () => {
      if (whole || gaps.length > 24 || !article.contains(range.commonAncestorContainer))
        return readShardSelection(article, range, selected, signal, check, projectFolds);
      const budget = createReaderTaskBudget(signal);
      for (let i = 0; i < gaps.length; i += 4) {
        check();
        const jobs: Promise<void>[] = [];
        const batch = gaps.slice(i, i + 4);
        for (const root of batch)
          root.dispatchEvent(
            new CustomEvent("airi:materialize", {
              bubbles: true,
              detail: { pin: true, signal, waitUntil: (job: Promise<void>) => jobs.push(job) },
            }),
          );
        await Promise.all(jobs);
        check();
        if (batch.some(missing)) throw Error("正文还未载入完整，请重试复制。");
        // Runtime labels (including ownership links) are part of the text
        // the reader would select after scrolling through the same blocks.
        await Promise.all(
          batch.map(async (root) => {
            if (!containsLayoutOwner(root)) return;
            await prepareDocumentVisualLayouts(root, { signal });
            await waitForDslLayout(root, undefined, { signal });
          }),
        );
        const pause = budget();
        if (pause) await pause;
      }
      check();
      return selection.toString();
    };
    report("正在补齐选中的正文…", false);
    const text = prepare().then((value) => {
      check();
      return value;
    });
    // WebKit requires Clipboard.write in the initiating gesture. A restricted
    // origin can still use a synchronous copy event once the text is ready.
    const write = async () => {
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
        try {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
          return;
        } catch {
          await blob;
        }
      }
      const value = await text;
      check();
      try {
        await copyReaderText(value);
      } catch {
        check();
        ready = { current, value };
        report("正文已准备，请再次按复制快捷键完成复制。", false);
        timer = window.setTimeout(cancel, 30000);
      }
    };
    void write()
      .then(() => {
        if (!signal.aborted && !ready) report("已复制正文");
      })
      .catch((error) => {
        if (!signal.aborted) {
          operation.abort();
          report(current() ? "正文未能复制，请检查资源和连接后重试。" : "选区已变化，请重新复制。");
          if (current()) console.error("[reader:copy]", error);
        }
      })
      .finally(() => {
        if (pending === operation) pending = undefined;
      });
  });
}
