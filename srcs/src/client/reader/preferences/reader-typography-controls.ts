import { DEFAULTS } from "./defaults";
import { $, LS, lsGet, lsSet, isShortcutEditingTarget, consumePageShortcut } from "../../util";
import { SHORTCUTS, matches } from "../shortcuts";
import {
  captureReadingAnchor,
  restoreReadingAnchor,
  type ReadingAnchor as ZoomAnchor,
} from "../../reading/reading-anchor";
import { notifyReaderLayout } from "../../reading/layout/reader-geometry";
import { layoutCodeProjections } from "../../code/code-projection.mjs";
import { formatRangeValue, syncRangeControl, snapRangeValue } from "../../code/range-controls";
import { onReaderPreferencesResume } from "./reader-preferences-resume";

/** Controls and their source/anchor transaction bind before optional directory
 * decoding, search or editor startup. No preparation barrier owns user input. */
export function initTypographyControls(contentWrap: HTMLElement): void {
  const layout = DEFAULTS.layout,
    centerlineY = () => innerHeight / 2;
  /* ---------- 正文字号：显示面板滑条 + Control+Shift 快捷键 ---------- */
  const FS_MIN = layout.fontScaleRange.min,
    FS_MAX = layout.fontScaleRange.max,
    FS_STEP = layout.fontScaleRange.step;
  const zoomHud = $("zoom-hud");
  let zoomHudTimer = 0;
  const initialScale = (id: string, key: string, fallback: number) => {
    const input = $<HTMLInputElement>(id);
    // A control can receive input while the rest of reader boot is pending.
    // Its changed value already expresses intent and must survive setup.
    if (input && input.value !== input.defaultValue) return Number(input.value) / 100;
    return snapRangeValue(parseFloat(lsGet(key) ?? "") || fallback, layout.fontScaleRange);
  };
  let fontScale = Math.min(
    FS_MAX,
    Math.max(FS_MIN, initialScale("font-scale", LS.fontScale, DEFAULTS.fontScale)),
  );
  let committedFontScale = fontScale;
  const fontScaleInput = $<HTMLInputElement>("font-scale");
  const fontScaleValue = $<HTMLOutputElement>("font-scale-value");
  const syncFontScaleControls = () => {
    const percent = fontScale * 100;
    if (fontScaleInput) {
      fontScaleInput.value = String(percent);
      syncRangeControl(fontScaleInput);
      fontScaleInput.setAttribute("aria-valuetext", `${formatRangeValue(percent)}%`);
    }
    if (fontScaleValue) fontScaleValue.textContent = `${formatRangeValue(percent)}%`;
  };
  const layoutTypography = (code: boolean) => {
    const roots: HTMLElement[] = [contentWrap];
    // Reading surfaces enter the typography transaction before source code
    // metrics are read. Their presentation commits after anchor restoration.
    dispatchEvent(new CustomEvent("airi:typography-style-change", { detail: { roots } }));
    if (code) layoutCodeProjections(roots, { typographyOnly: true });
  };
  const applyFontScale = () => {
    // 固定 DSL 表头挂在 document.body 下，必须从根节点继承同一缩放值。
    document.documentElement.style.setProperty("--font-scale", String(fontScale));

    layoutTypography(true);
    notifyReaderLayout("font-scale");
    syncFontScaleControls();
  };
  const showZoomHud = () => {
    if (!zoomHud) return;
    zoomHud.textContent = `${Math.round(fontScale * 100)}%`;
    zoomHud.classList.add("show");
    clearTimeout(zoomHudTimer);
    zoomHudTimer = window.setTimeout(() => zoomHud.classList.remove("show"), layout.timers.zoomHudMs);
  };

  /* 记录视口中的一个真实 DOM 锚点，而不是拿整篇文档高度做比例换算。
     标题 margin、定制图、代码块等都不会随正文按同一比例变化，后者在长页上
     会积累成很大的漂移。优先锚住光标处的字符；取不到字符时锚住元素内的
     相对纵向位置。缩放后只补偿这个锚点在视口中的位移。 */
  const captureZoomAnchor = (x: number, y: number) => captureReadingAnchor(contentWrap, x, y);
  const restoreZoomAnchor = restoreReadingAnchor;
  // Coalesce the controls changed in one input task, without waiting for an
  // extra animation frame before starting the first native layout. Browser
  // range inputs already arrive with the rendering cadence; mixed programmatic
  // controls still enter one source/anchor/mirror transaction.
  let zoomCommitQueued = false;
  let pendingZoomAnchor: ZoomAnchor | null = null;
  const pendingBlockScales = new Map<string, number>();
  const normalizeScale = (n: number) => snapRangeValue(n, layout.fontScaleRange);
  const commitFontScale = () => {
    zoomCommitQueued = false;
    if (!pendingZoomAnchor || (fontScale === committedFontScale && !pendingBlockScales.size)) {
      pendingZoomAnchor = null;
      dispatchEvent(new Event("airi:typography-commit"));
      return;
    }
    const anchor = pendingZoomAnchor;
    pendingZoomAnchor = null;
    const bodyChanged = fontScale !== committedFontScale;
    const codeChanged = pendingBlockScales.has("--code-font-scale");
    for (const [name, value] of pendingBlockScales)
      document.documentElement.style.setProperty(name, String(value));
    pendingBlockScales.clear();
    committedFontScale = fontScale;
    if (bodyChanged) applyFontScale();
    else {
      layoutTypography(codeChanged);
      notifyReaderLayout("typography");
    }
    restoreZoomAnchor(anchor);
    dispatchEvent(new Event("airi:typography-commit"));
    lsSet(LS.fontScale, String(fontScale));
  };
  const queueFontCommit = () => {
    if (zoomCommitQueued) return;
    zoomCommitQueued = true;
    queueMicrotask(() => {
      if (zoomCommitQueued) commitFontScale();
    });
  };
  const previewFontScale = (next: number, clientX: number, clientY: number) => {
    const normalized = normalizeScale(next);
    if (normalized === fontScale && pendingZoomAnchor) {
      showZoomHud();
      return;
    }
    if (!pendingZoomAnchor) {
      dispatchEvent(new Event("airi:typography-start"));
      pendingZoomAnchor = captureZoomAnchor(clientX, clientY);
    }
    fontScale = normalized;
    syncFontScaleControls();
    showZoomHud();
    queueFontCommit();
  };
  // The head bootstrap already applied stored preferences before parsing the
  // article. Reapplying them here used to trigger three whole-reader layout
  // transactions even when no control had changed.
  if (Number(document.documentElement.style.getPropertyValue("--font-scale")) !== fontScale) applyFontScale();
  else syncFontScaleControls();
  fontScaleInput?.addEventListener("input", () => {
    previewFontScale(Number(fontScaleInput.value) / 100, innerWidth * 0.5, innerHeight * 0.5);
  });

  /* 代码块 / DSL 块字号：与正文缩放解耦的独立参数。滑杆直接改写各自 CSS
     变量并持久化，无需正文缩放的光标锚点与合成层预览——代码/DSL 重排范围
     小，连续拖动的即时 reflow 可以接受。 */
  let codeFontScale = Math.min(
    FS_MAX,
    Math.max(FS_MIN, initialScale("code-font-scale", LS.codeFontScale, DEFAULTS.codeFontScale)),
  );
  let dslFontScale = Math.min(
    FS_MAX,
    Math.max(FS_MIN, initialScale("dsl-font-scale", LS.dslFontScale, DEFAULTS.dslFontScale)),
  );
  const codeFontScaleInput = $<HTMLInputElement>("code-font-scale");
  const codeFontScaleValue = $<HTMLOutputElement>("code-font-scale-value");
  const dslFontScaleInput = $<HTMLInputElement>("dsl-font-scale");
  const dslFontScaleValue = $<HTMLOutputElement>("dsl-font-scale-value");
  const syncBlockScale = (input: HTMLInputElement | null, value: HTMLOutputElement | null, scale: number) => {
    const percent = scale * 100;
    if (input) {
      input.value = String(percent);
      syncRangeControl(input);
      input.setAttribute("aria-valuetext", `${formatRangeValue(percent)}%`);
    }
    if (value) value.textContent = `${formatRangeValue(percent)}%`;
  };
  let typographyControlsReady = false;
  const applyBlockScale = (next: number, blockVar: "--code-font-scale" | "--dsl-font-scale") => {
    const normalized = normalizeScale(next);
    if (typographyControlsReady) {
      if (!pendingZoomAnchor) {
        dispatchEvent(new Event("airi:typography-start"));
        pendingZoomAnchor = captureZoomAnchor(innerWidth * 0.5, innerHeight * 0.5);
      }
      pendingBlockScales.set(blockVar, normalized);
      queueFontCommit();
      return normalized;
    }
    // 固定 DSL 表头挂在 document.body 下，与正文缩放同理从根节点继承。
    if (Number(document.documentElement.style.getPropertyValue(blockVar)) !== normalized) {
      document.documentElement.style.setProperty(blockVar, String(normalized));
      layoutTypography(blockVar === "--code-font-scale");
    }
    return normalized;
  };
  const setCodeFontScale = (next: number) => {
    codeFontScale = applyBlockScale(next, "--code-font-scale");
    syncBlockScale(codeFontScaleInput, codeFontScaleValue, codeFontScale);
    lsSet(LS.codeFontScale, String(codeFontScale));
  };
  const setDslFontScale = (next: number) => {
    dslFontScale = applyBlockScale(next, "--dsl-font-scale");
    syncBlockScale(dslFontScaleInput, dslFontScaleValue, dslFontScale);
    lsSet(LS.dslFontScale, String(dslFontScale));
  };
  setCodeFontScale(codeFontScale);
  setDslFontScale(dslFontScale);
  typographyControlsReady = true;
  codeFontScaleInput?.addEventListener("input", () => {
    setCodeFontScale(Number(codeFontScaleInput.value) / 100);
  });
  dslFontScaleInput?.addEventListener("input", () => {
    setDslFontScale(Number(dslFontScaleInput.value) / 100);
  });

  // Fixed overlays inherit their own scale without reflowing the article.
  const bindSurfaceScale = (id: string, key: string, fallback: number) => {
    const input = $<HTMLInputElement>(id);
    const output = $<HTMLOutputElement>(id + "-value");
    const property = "--" + id;
    const style = document.documentElement.style;
    const set = (next: number) => {
      const scale = normalizeScale(next);
      if (Number(style.getPropertyValue(property)) !== scale) style.setProperty(property, String(scale));
      syncBlockScale(input, output, scale);
      lsSet(key, String(scale));
    };
    set(initialScale(id, key, fallback));
    input?.addEventListener("input", () => set(Number(input.value) / 100));
    return (saved: ReadonlyMap<string, string | null>) => {
      const next = normalizeScale(parseFloat(saved.get(key) ?? "") || fallback);
      if (Number(style.getPropertyValue(property)) !== next) set(next);
    };
  };
  const restoreUiFont = bindSurfaceScale("ui-font-scale", LS.uiFontScale, DEFAULTS.uiFontScale);
  const restoreGuideFont = bindSurfaceScale("guide-font-scale", LS.guideFontScale, DEFAULTS.guideFontScale);
  const restoreCodeMenuFont = bindSurfaceScale("code-menu-font-scale", LS.codeMenuFontScale, 1);
  onReaderPreferencesResume(
    [
      LS.fontScale,
      LS.codeFontScale,
      LS.dslFontScale,
      LS.uiFontScale,
      LS.guideFontScale,
      LS.codeMenuFontScale,
    ],
    (saved) => {
      const body = normalizeScale(parseFloat(saved.get(LS.fontScale) ?? "") || DEFAULTS.fontScale);
      const code = normalizeScale(parseFloat(saved.get(LS.codeFontScale) ?? "") || DEFAULTS.codeFontScale);
      const dsl = normalizeScale(parseFloat(saved.get(LS.dslFontScale) ?? "") || DEFAULTS.dslFontScale);
      if (body !== fontScale) previewFontScale(body, innerWidth / 2, centerlineY());
      if (code !== codeFontScale) setCodeFontScale(code);
      if (dsl !== dslFontScale) setDslFontScale(dsl);
      restoreUiFont(saved);
      restoreGuideFont(saved);
      restoreCodeMenuFont(saved);
    },
  );

  /* 键盘没有光标锚点，保持视口中央正在阅读的字符不动。浏览器自身的
     Cmd/Ctrl +/-/0 与 Cmd/Ctrl+滚轮完全不接管。 */
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (isShortcutEditingTarget(e.target)) return;
    if (matches(SHORTCUTS.fontSizeUp, e)) {
      consumePageShortcut(e);
      previewFontScale(fontScale + FS_STEP, innerWidth * 0.5, innerHeight * 0.5);
    } else if (matches(SHORTCUTS.fontSizeDown, e)) {
      consumePageShortcut(e);
      previewFontScale(fontScale - FS_STEP, innerWidth * 0.5, innerHeight * 0.5);
    } else if (matches(SHORTCUTS.fontSizeReset, e)) {
      consumePageShortcut(e);
      previewFontScale(1, innerWidth * 0.5, innerHeight * 0.5);
    }
  });
  addEventListener(
    "resize",
    () => {
      if (pendingZoomAnchor) commitFontScale();
    },
    { passive: true },
  );
}
