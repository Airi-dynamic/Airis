import { initReviewWindows } from "./review-windows";
import { initReviewFolds } from "./review-folds";
import { publishCodeView, reviewDiffMode, reviewDiffNarrow } from "../code/code-view-state";
import { displayWidth } from "../../shared/text-width.mjs";

type ReviewSide = "before" | "after";
type ReviewScrollMetadata =
  | { version: 3; sides: Record<ReviewSide, { present: boolean; width: number }> }
  | { version: 2; blocks: Array<Partial<Record<ReviewSide, { path?: string; text?: string }>>> };

const selector = "[data-review-diff]";
const bound = new WeakMap<HTMLElement, { resume(): void; fit(narrow: boolean): void }>();
let layout: MediaQueryList | undefined;
let helpersReady = false;
export function initReviewDiff(root: ParentNode = document, { once = false } = {}): void {
  const mounted = [
    ...(root instanceof HTMLElement && root.matches(selector) ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(selector),
  ];
  if (!mounted.length) return;
  const responsive = (layout ??= matchMedia(reviewDiffNarrow));
  if (!once && !helpersReady) {
    helpersReady = true;
    initReviewWindows();
    initReviewFolds();
    responsive.addEventListener("change", ({ matches }) => {
      for (const view of document.querySelectorAll<HTMLElement>(selector)) bound.get(view)?.fit(matches);
    });
  }
  const views = mounted.filter((view) => {
    const controller = bound.get(view);
    if (!controller) return true;
    if (!once) controller.resume();
    return false;
  });
  if (!views.length) return;
  // 代码区是可横向滚动的区域；显式给 tab 停靠点，键盘才能聚焦并用方向键滚动。
  for (const view of views) view.tabIndex = 0;
  for (const view of views) {
    const mode = view.querySelector<HTMLButtonElement>("[data-diff-mode]");
    const setMode = (next: "unified" | "split") => {
      if (view.dataset.mode === next) return false;
      view.dataset.mode = next;
      if (mode) mode.textContent = next === "unified" ? "双栏视图" : "统一视图";
      return true;
    };
    setMode(reviewDiffMode(view, responsive.matches));
    const payload = JSON.parse(
      view.querySelector("[data-diff-model]")?.textContent ?? "{}",
    ) as ReviewScrollMetadata;
    const legacyBlocks = payload.version === 3 ? [] : payload.blocks;
    const tracks = document.createElement("div");
    tracks.className = "rd-scrolltracks";
    tracks.dataset.searchIgnore = "";
    // One shared offset keeps both columns on the same source column, the way a
    // side-by-side editor does; per-side offsets let the panes drift apart.
    let position = Number(view.dataset.codeScrollLeft) || 0;
    let width = 0;
    const rails: { side: ReviewSide; track: HTMLElement; spacer: HTMLElement; inset: number }[] = [];
    for (const side of ["before", "after"] as const) {
      const summary = payload.version === 3 ? payload.sides[side] : null;
      if (
        view.hasAttribute("data-source-only") &&
        !(summary ? summary.present : legacyBlocks.some((block) => block[side]?.path))
      )
        continue;
      const track = document.createElement("div");
      track.className = "rd-scrolltrack";
      track.dataset.scrollSide = side;
      track.tabIndex = 0;
      track.setAttribute("role", "region");
      track.setAttribute("aria-label", `${side === "before" ? "旧" : "新"}版代码水平滚动`);
      let sideWidth = summary?.width ?? 0;
      if (!summary)
        for (const block of legacyBlocks)
          for (const line of (block[side]?.text ?? "").split("\n"))
            sideWidth = Math.max(sideWidth, displayWidth(line, 4));
      width = Math.max(width, sideWidth);
      const spacer = document.createElement("div");
      spacer.style.height = "1px";
      track.append(spacer);
      const rail = { side, track, spacer, inset: 0 };
      rails.push(rail);
      track.addEventListener("keydown", (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const unit = width ? (spacer.getBoundingClientRect().width - rail.inset) / width : 0;
        position =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? maxOffset()
              : position + (event.key === "ArrowRight" ? unit : -unit);
        synchronize();
      });
      tracks.append(track);
    }
    // Every row and both versions share the longest displayed source column,
    // including aligned author notes. Shorter rows can follow that camera.
    for (const side of ["before", "after"]) view.style.setProperty(`--rd-width-${side}`, `${width}ch`);
    view.querySelector(".rd-body")?.before(tracks);
    // 参与共享横向偏移的只有代理轨道与 diff 单元格本身。
    const columns = "[data-scroll-side],.rd-cell > code";
    const scrollers = () => Array.from(view.querySelectorAll<HTMLElement>(columns));
    mode?.addEventListener("click", () => {
      const next = view.dataset.mode === "unified" ? "split" : "unified";
      view.dataset.diffModeChoice = next;
      setMode(next);
      // Unified mode hides equal before cells. A hidden cell can keep its
      // previous native offset even when the shared position is reset. Apply
      // that position after revealing it so both versions show the same column.
      synchronize(true);
    });
    const maxOffset = () => {
      for (const rail of rails) {
        // Unified rows share one full-width column. Equal before cells are
        // hidden, so their rail must use that visible column rather than keep
        // the narrower inset measured in split mode.
        const column = view.dataset.mode === "unified" ? ".rd-cell" : `.rd-${rail.side}`;
        const code = [...view.querySelectorAll<HTMLElement>(`${column} > code`)].find(
          (code) => code.clientWidth > 0,
        );
        if (code) {
          const style = getComputedStyle(code);
          // Rails span the complete column; code starts after its native line
          // gutter and also owns end padding. Their scroll offsets must agree.
          rail.inset =
            rail.track.clientWidth -
            code.clientWidth +
            parseFloat(style.paddingLeft) +
            parseFloat(style.paddingRight);
        }
        rail.spacer.style.width = `calc(${width}ch + ${rail.inset}px)`;
      }
      return scrollers().reduce((max, el) => Math.max(max, el.scrollWidth - el.clientWidth), 0);
    };
    const synchronize = (reflow = false) => {
      const maximum = maxOffset();
      position = Math.min(maximum, Math.max(0, position));
      for (const el of scrollers()) el.scrollLeft = position;
      if (
        document.getElementById("content-wrap")?.contains(view) &&
        publishCodeView(view, position, reflow)
      ) {
        dispatchEvent(new CustomEvent("airi:presentation-commit", { detail: { root: view, kind: "view" } }));
      }
      view.dispatchEvent(
        new CustomEvent("airi:review-horizontal-position", { detail: { position, maximum } }),
      );
    };
    view.addEventListener("airi:review-horizontal-request", (event: Event) => {
      const request = (event as CustomEvent<{ position?: number; maximum?: number }>).detail;
      if (request?.position !== undefined) {
        if (request.position === position) return;
        // A native model can be narrower than this review's global columns.
        // Its layout clamp must not pull every other window back to the left.
        const max = request.maximum ?? Infinity;
        if (position > max && request.position >= max - 1) return;
        position = request.position;
      }
      synchronize();
    });
    let selectionGesture: { origin: HTMLElement; lifetime: AbortController } | undefined;
    const selectionCode = () => {
      if (!selectionGesture) return;
      const node = getSelection()?.focusNode,
        element = node instanceof Element ? node : node?.parentElement,
        code = element?.closest<HTMLElement>(".rd-cell > code");
      return code && view.contains(code) ? code : selectionGesture.origin;
    };
    const acceptPosition = (target: HTMLElement) => {
      const max = target.scrollWidth - target.clientWidth;
      if (position > max && target.scrollLeft >= max - 1) return;
      position = target.scrollLeft;
      synchronize();
    };
    view.addEventListener("pointerdown", (event) => {
      selectionGesture?.lifetime.abort();
      selectionGesture = undefined;
      const origin = (event.target as Element).closest<HTMLElement>(".rd-cell > code");
      if (event.button !== 0 || !origin) return;
      const lifetime = new AbortController(),
        pointer = event.pointerId;
      selectionGesture = { origin, lifetime };
      const finish = (event: Event) => {
        if (event instanceof PointerEvent && event.pointerId !== pointer) return;
        const code = selectionCode();
        if (event.type === "pointerup" && code && code.scrollLeft !== position) acceptPosition(code);
        selectionGesture = undefined;
        lifetime.abort();
      };
      for (const type of ["pointerup", "pointercancel", "blur"])
        window.addEventListener(type, finish, { capture: true, signal: lifetime.signal });
    });
    view.addEventListener(
      "scroll",
      (event) => {
        const target = event.target as HTMLElement;
        if (!target.matches(columns) || target.scrollLeft === position) return;
        // A narrower column pins at its own maximum rather than dragging the wider
        // one back; only a real gesture moves the shared offset.
        const max = target.scrollWidth - target.clientWidth;
        if (position > max && target.scrollLeft >= max - 1) return;
        if (target.matches(".rd-cell > code") && target !== selectionCode()) {
          // Static rows render the shared camera. History restoration and
          // window materialization can scroll one row without a reader pan.
          // Only an active native text-selection gesture owns that input.
          target.scrollLeft = position;
          return;
        }
        position = target.scrollLeft;
        synchronize();
      },
      true,
    );
    // 行号列、折叠条与「跳过 N 行」标记自己不可滚动，指针落在它们上面时浏览器
    // 不会移动任何单元格。横向手势的响应区放宽到整个代码体：凡是落在 .rd-body
    // 里的左右滚动都由这里代跑，共享偏移仍旧是唯一事实。
    view.addEventListener(
      "wheel",
      (event) => {
        const target = event.target as HTMLElement;
        if (!target.closest(".rd-body")) return;
        const delta =
          Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.shiftKey ? event.deltaY : 0;
        if (!delta) return;
        const max = maxOffset();
        if (max <= 0) return;
        event.preventDefault();
        position = Math.min(max, Math.max(0, position + delta));
        synchronize();
      },
      { passive: false },
    );
    view.addEventListener("airi:review-window-materialized", (event) => {
      // Virtual windows can arrive after the shared offset has changed. Only
      // synchronize the new rows, and avoid a layout flush for the default zero.
      const root = event.target;
      if (!position || !(root instanceof HTMLElement)) return;
      for (const el of root.querySelectorAll<HTMLElement>(".rd-cell > code")) el.scrollLeft = position;
    });
    // Preparation can restore the scalar while native cells still have no
    // installed scroll extent. Hand it to this same controller on activation.
    bound.set(view, {
      resume() {
        position = Number(view.dataset.codeScrollLeft) || 0;
        synchronize(setMode(reviewDiffMode(view, responsive.matches)));
      },
      fit(narrow) {
        if (setMode(reviewDiffMode(view, narrow))) synchronize(true);
      },
    });
    synchronize();
  }
}
