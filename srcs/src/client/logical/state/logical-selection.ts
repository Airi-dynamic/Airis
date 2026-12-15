import { hasLogicalPresentationText } from "../../../shared/logical/logical-presentation-policy.mjs";
import { logicalDocumentFromPage } from "../logical-document";
import {
  captureReadingPoint,
  resolveReadingPoint,
  type LogicalReadingPoint,
} from "../../reading/windows/reading-point";
import { logicalDocumentText } from "../logical-document-text";
import { activeReadingSurface } from "../../reader/reader-surface";
import { registerLogicalSelectionReader } from "./logical-selection-owner";
import {
  materializeReadingTargets,
  revealAncestors,
  warmReadingViewport,
} from "../../reading/windows/section-folds";
import { reserveReadingAnchor } from "../../reading/reading-anchor";
import { readerGeometry } from "../../reading/layout/reader-geometry";
import { nativeCopyRange } from "../body/logical-native-copy";
import { copyReaderText, isReaderTextCopy } from "../../clipboard";

/** Native selection still owns handles and highlighting. Copy resolves the
 * immutable logical range, including bodies missing from mounted placeholders.
 * Native focus and endpoints remain pinned. Unsupported component documents
 * retain protection for every intersected window. */
export function initLogicalSelection(article: HTMLElement): void {
  const trace = new URL(location.href).searchParams.has("reader-timing");
  let generation = logicalDocumentFromPage(),
    marker = document.getElementById("airi-logical-document"),
    pending: AbortController | null = null,
    notice: HTMLElement | null = null,
    timer = 0,
    copySequence = 0,
    selectionRevision = 0;
  type Snapshot = { start: LogicalReadingPoint | null; end: LogicalReadingPoint | null };
  type CopyIdentity = {
    source: typeof generation;
    selected: Snapshot;
    revision: number;
    lifetime: AbortController;
  };
  let selectionIdentity: string | undefined,
    preparingCopy: CopyIdentity | undefined,
    preparedCopy: (CopyIdentity & { parts: string[] }) | undefined;
  let cached: {
    anchor: Node | null;
    focus: Node | null;
    anchorOffset: number;
    focusOffset: number;
    source: typeof generation;
    value: Snapshot | null;
  } | null = null;
  const snapshot = (selection: Selection): Snapshot | null => {
    if (
      !article.isConnected ||
      activeReadingSurface() !== "document" ||
      selection.isCollapsed ||
      selection.rangeCount !== 1 ||
      !hasLogicalPresentationText(generation?.manifest) ||
      !generation?.manifest.flow
    )
      return null;
    if (
      cached &&
      cached.source === generation &&
      cached.anchor === selection.anchorNode &&
      cached.focus === selection.focusNode &&
      cached.anchorOffset === selection.anchorOffset &&
      cached.focusOffset === selection.focusOffset
    )
      return cached.value;
    const range = selection.getRangeAt(0);
    let value: Snapshot | null = null;
    if (range.comparePoint(article, 0) === 0 && range.comparePoint(article, article.childNodes.length) === 0)
      value = { start: null, end: null };
    else if (
      range.startContainer instanceof Text &&
      range.endContainer instanceof Text &&
      [range.startContainer, range.endContainer].every((node) =>
        node.parentElement?.closest("[id]")?.hasAttribute("data-search-owner"),
      )
    ) {
      const start = captureReadingPoint(range.startContainer, range.startOffset),
        end = captureReadingPoint(range.endContainer, range.endOffset);
      if (start && end) value = { start, end };
    }
    cached = {
      anchor: selection.anchorNode,
      focus: selection.focusNode,
      anchorOffset: selection.anchorOffset,
      focusOffset: selection.focusOffset,
      source: generation,
      value,
    };
    return value;
  };
  registerLogicalSelectionReader({
    owns: (selection) => snapshot(selection) !== null,
    capture(selection) {
      const selected = snapshot(selection);
      if (!selected || !generation) return null;
      const range = selection.getRangeAt(0);
      return {
        ...selected,
        kind: "logical",
        version: 1,
        root: generation.manifest.root,
        backward: selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset,
      };
    },
    async restore(value, signal) {
      if (
        activeReadingSurface() !== "document" ||
        !generation ||
        value.version !== 1 ||
        value.root !== generation.manifest.root ||
        !article.isConnected ||
        (value.start === null) !== (value.end === null)
      )
        return false;
      const pointValid = (point: LogicalReadingPoint | null) =>
        point === null ||
        (typeof point?.owner === "string" &&
          Number.isSafeInteger(point.offset) &&
          point.offset >= 0 &&
          (point.affinity === undefined || point.affinity === "forward" || point.affinity === "backward"));
      if (!pointValid(value.start) || !pointValid(value.end)) return false;
      const source = generation;
      const geometry = readerGeometry(),
        contentWrap = article.parentElement,
        reservation = contentWrap
          ? reserveReadingAnchor(
              contentWrap,
              (geometry.content.left + geometry.content.right) / 2,
              geometry.top + 24,
              signal,
            )
          : null;
      try {
        if (value.start && value.end) {
          const targets = await materializeReadingTargets([value.start.owner, value.end.owner], signal);
          if (!targets || signal.aborted || generation !== source) return false;
          for (const target of targets) if (target) revealAncestors(target);
        }
        if (signal.aborted || generation !== source) return false;
        const selection = getSelection();
        if (!selection) return false;
        if (!value.start || !value.end) {
          selection.setBaseAndExtent(
            article,
            value.backward ? article.childNodes.length : 0,
            article,
            value.backward ? 0 : article.childNodes.length,
          );
        } else {
          const start = resolveReadingPoint(value.start),
            // Older snapshots lacked boundary affinity. A selection's end
            // belongs before the following inline box unless explicitly saved
            // on that box's forward edge.
            end = resolveReadingPoint({ ...value.end, affinity: value.end.affinity ?? "backward" });
          if (!start || !end) return false;
          const [anchor, focus] = value.backward ? [end, start] : [start, end];
          selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
        }
        // Install the native range before warming. Its logical endpoints then
        // protect only their own rows while the ordinary viewport is refined.
        await warmReadingViewport(article, signal);
        if (signal.aborted || generation !== source) return false;
        return true;
      } finally {
        reservation?.release();
      }
    },
  });
  const syncSelection = (selected: Snapshot | null) => {
    const identity = JSON.stringify(selected);
    if (identity === selectionIdentity) return;
    selectionIdentity = identity;
    selectionRevision++;
    preparingCopy = undefined;
    preparedCopy = undefined;
  };
  document.addEventListener("selectionchange", () => {
    // Resolve authored points for Copy, not on every native drag update.
    // A virtual window can replace native endpoints without a new selection.
    cached = null;
  });
  const report = (message: string, transient = false) => {
    clearTimeout(timer);
    if (!notice) {
      notice = document.createElement("div");
      notice.className = "reader-notice reader-notice--toast reader-notice--selection";
      notice.setAttribute("role", "status");
      notice.dataset.searchIgnore = "";
      document.body.append(notice);
    }
    notice.textContent = message;
    notice.hidden = false;
    if (transient)
      timer = window.setTimeout(() => {
        if (notice) notice.hidden = true;
      }, 2400);
  };
  addEventListener("compiler:patch-committed", () => {
    cached = null;
    preparingCopy = undefined;
    preparedCopy = undefined;
    pending?.abort();
    const next = document.getElementById("airi-logical-document");
    generation = next && next !== marker ? logicalDocumentFromPage() : null;
    marker = next;
  });
  addEventListener("pagehide", () => {
    cached = null;
    preparingCopy = undefined;
    preparedCopy = undefined;
    pending?.abort();
  });
  for (const type of [
    "airi:section-visibility",
    "airi:context-visibility",
    "airi:logical-state-committed",
    "airi:dsl-source-visibility-changed",
    "airi:typography-start",
    "airi:presentation-start",
    "resize",
  ])
    addEventListener(type, () => {
      preparingCopy = undefined;
      preparedCopy = undefined;
      pending?.abort();
    });
  const retirePending = () => {
    preparingCopy = undefined;
    pending?.abort();
    pending = null;
    clearTimeout(timer);
    if (notice) notice.hidden = true;
  };
  document.addEventListener("copy", (event) => {
    // The temporary native textarea already contains this operation's complete
    // text. Its nested Copy must not cancel the logical operation that owns it.
    if (isReaderTextCopy()) return;
    const ready = preparedCopy;
    preparedCopy = undefined;
    const target = event.composedPath()[0];
    if (
      target instanceof Element &&
      target.closest("input,textarea,select,[contenteditable=true],[data-airi-monaco]")
    ) {
      retirePending();
      return;
    }
    const selection = getSelection();
    if (
      !event.defaultPrevented &&
      selection?.rangeCount === 1 &&
      !selection.isCollapsed &&
      activeReadingSurface() === "document" &&
      nativeCopyRange(selection.getRangeAt(0), article)
    ) {
      retirePending();
      if (trace)
        console.debug(
          "[reader timing] copy",
          JSON.stringify({ operation: ++copySequence, stage: "native-handoff" }),
        );
      return;
    }
    const source = generation,
      selected = selection && snapshot(selection);
    syncSelection(selected ?? null);
    if (event.defaultPrevented || !selected || !source?.manifest.flow) {
      retirePending();
      return;
    }
    if (
      preparingCopy &&
      preparingCopy.lifetime === pending &&
      !pending.signal.aborted &&
      preparingCopy.source === source &&
      preparingCopy.revision === selectionRevision &&
      JSON.stringify(preparingCopy.selected) === JSON.stringify(selected)
    ) {
      event.preventDefault();
      if (trace)
        console.debug(
          "[reader timing] copy",
          JSON.stringify({ operation: ++copySequence, stage: "preparing-reused" }),
        );
      report("正在复制正文…");
      return;
    }
    // A different Copy owns the clipboard, including native/input handoffs.
    retirePending();
    if (
      ready?.source === source &&
      ready.revision === selectionRevision &&
      JSON.stringify(ready.selected) === JSON.stringify(selected) &&
      event.clipboardData
    ) {
      // The first gesture may still be awaiting the browser's asynchronous
      // clipboard acknowledgement. A repeated trusted Copy can hand the same
      // frozen text to the native event without reading the document again.
      event.clipboardData.setData("text/plain", ready.parts.join(""));
      event.preventDefault();
      if (trace)
        console.debug(
          "[reader timing] copy",
          JSON.stringify({ operation: ++copySequence, stage: "prepared-native-handoff" }),
        );
      report("已复制正文", true);
      return;
    }
    const { start, end } = selected;
    event.preventDefault();
    const lifetime = new AbortController();
    const revision = selectionRevision,
      operation = ++copySequence,
      started = performance.now(),
      timing = (stage: string) => {
        if (trace)
          console.debug(
            "[reader timing] copy",
            JSON.stringify({
              operation,
              stage,
              elapsedMs: performance.now() - started,
              current: pending === lifetime,
              aborted: lifetime.signal.aborted,
              visibility: document.visibilityState,
              focused: document.hasFocus(),
            }),
          );
      };
    let preparedText = false,
      failed = false;
    pending = lifetime;
    preparingCopy = { source, selected, revision, lifetime };
    report("正在复制正文…");
    lifetime.signal.addEventListener(
      "abort",
      () => {
        if (pending === lifetime && !preparedText && !failed) report("复制已取消，请重新选择后复制。", true);
      },
      { once: true },
    );
    timing("started");
    const text = (async () => {
      const first = start ? await source.location(start.owner, lifetime.signal) : null,
        last = end ? await source.location(end.owner, lifetime.signal) : null;
      if ((start && !first) || (end && !last)) throw Error("选区地址已失效");
      const parts: string[] = [];
      for await (const chunk of logicalDocumentText(
        source,
        { from: first?.from ?? 0, to: first?.to ?? 0, ...(start ? { point: start } : {}) },
        {
          from: last?.from ?? 0,
          to: last?.to ?? source.manifest.flow!.count,
          ...(end ? { point: end } : {}),
        },
        lifetime.signal,
      ))
        parts.push(chunk);
      lifetime.signal.throwIfAborted();
      const result = new Blob(parts, { type: "text/plain" });
      timing("text-ready");
      preparedText = true;
      if (preparingCopy?.lifetime === lifetime) preparingCopy = undefined;
      if (pending === lifetime) {
        const selection = getSelection();
        syncSelection(selection ? snapshot(selection) : null);
        if (revision === selectionRevision) {
          preparedCopy = { source, selected, revision, parts, lifetime };
          report("正文已准备，等待浏览器写入；可再次按复制快捷键直接提交。");
        } else report("正文已准备，等待浏览器写入剪贴板…");
      }
      return result;
    })();
    void text.catch(() => {});
    // Start the clipboard write in the actual Copy gesture; resource reads
    // supply its promised Blob without requiring a second gesture on WebKit.
    const promisedClipboard =
      typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined";
    let write: Promise<void>;
    try {
      write = promisedClipboard
        ? navigator.clipboard.write([new ClipboardItem({ "text/plain": text })])
        : text.then(async (value) => {
            const content = await value.text();
            lifetime.signal.throwIfAborted();
            await copyReaderText(content);
          });
    } catch (error) {
      write = Promise.reject(error);
    }
    void write
      .then(() => {
        timing("written");
        if (preparedCopy?.lifetime === lifetime) preparedCopy = undefined;
        if (pending === lifetime && !lifetime.signal.aborted) report("已复制正文", true);
      })
      .catch((error) => {
        timing("failed");
        if (!promisedClipboard && preparedCopy?.lifetime === lifetime && !lifetime.signal.aborted) {
          // HTTP origins cannot start a promised ClipboardItem. If native
          // copy needs a renewed gesture, retain the complete logical text
          // for the existing synchronous copy-event handoff above.
          report("正文已准备，请再次按复制快捷键完成复制。");
          return;
        }
        if (!lifetime.signal.aborted) {
          failed = true;
          console.error("[reader:copy]", error);
          report("正文未能复制，请重试。", true);
        } else if (pending === lifetime && !preparedText) report("复制已取消，请重新选择后复制。", true);
        lifetime.abort();
      })
      .finally(() => {
        if (preparingCopy?.lifetime === lifetime) preparingCopy = undefined;
        if (pending === lifetime) pending = null;
      });
  });
}
