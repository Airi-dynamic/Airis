/** A wrapped identity keeps one border box, tightened to its longest text line.
 * Measure mounted labels only; their qualifier/case break opportunities stay intact. */
const fitted = new WeakMap<HTMLElement, string>();
export function fitSymbolFrames(root: ParentNode, force = false): void {
  const pending: { code: HTMLElement; style: CSSStyleDeclaration; key: string }[] = [];
  for (const code of root.querySelectorAll<HTMLElement>(".toc-section-symbols > code")) {
    const width = code.parentElement?.clientWidth ?? 0;
    if (!width || !code.getClientRects().length) continue;
    const style = getComputedStyle(code);
    const key = [width, code.textContent, style.font, style.letterSpacing, style.wordSpacing].join("/");
    if (!force && fitted.get(code) === key) continue;
    pending.push({ code, style, key });
  }
  // Release old fits together before measuring, so widening a pane can restore
  // a single line and one label cannot constrain the next label's natural fit.
  for (const { code } of pending) code.style.removeProperty("inline-size");
  const sizes = pending.map(({ code, style, key }) => {
    const lines: { top: number; left: number; right: number }[] = [];
    const text = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = text.nextNode(); node; node = text.nextNode()) {
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (!rect.width || !rect.height) continue;
        const line = lines.find((line) => Math.abs(line.top - rect.top) < 0.5);
        if (line) {
          line.left = Math.min(line.left, rect.left);
          line.right = Math.max(line.right, rect.right);
        } else lines.push({ top: rect.top, left: rect.left, right: rect.right });
      }
    }
    const inset = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
      .map((value) => parseFloat(value) || 0)
      .reduce((sum, value) => sum + value, 0);
    const longest = Math.max(0, ...lines.map((line) => line.right - line.left));
    return {
      code,
      key,
      width: lines.length > 1 ? Math.ceil(longest + (style.boxSizing === "border-box" ? inset : 0)) : 0,
    };
  });
  for (const { code, key, width } of sizes) {
    if (width) code.style.inlineSize = `${width}px`;
    fitted.set(code, key);
  }
}

/** One bounded sidebar observer follows window recycling and pane resizing. */
export function initSymbolFrames(pane: HTMLElement, signal: AbortSignal): void {
  let frame = 0;
  let force = false;
  const schedule = () => {
    if (!frame && !signal.aborted)
      frame = requestAnimationFrame(() => {
        frame = 0;
        fitSymbolFrames(pane, force);
        force = false;
      });
  };
  const fontsChanged = () => {
    force = true;
    schedule();
  };
  const mutations = new MutationObserver(schedule);
  mutations.observe(pane, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "hidden"],
  });
  const resize = new ResizeObserver(schedule);
  resize.observe(pane);
  addEventListener("airi:reader-layout", schedule, { signal });
  document.fonts.addEventListener("loadingdone", fontsChanged, { signal });
  signal.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      resize.disconnect();
    },
    { once: true },
  );
  schedule();
}
