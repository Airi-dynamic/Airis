import { wrapSearchPresentation } from "../search/ui/presentation-mutations.mjs";
/** The static code DOM is shared by the reader and its pixel preparation.
 * Wrapping changes direct-child CSS selectors, so it is a layout operation,
 * even before an editor exists. It must happen in both renderers. */
export const CODE_PROJECTION_CSS =
  ".airi-code-frame{position:relative}pre.airi-code-surface{box-sizing:content-box}" +
  "pre[data-code-view-projection]>code,[data-review-diff][data-code-view-projection] .rd-cell>code>*{translate:calc(-1 * var(--code-scroll-left)) 0}" +
  "pre[data-code-surface=editor][data-code-view-projection]>code[data-code-gutter]::before{translate:var(--code-scroll-left) 0}";
export function wrapCodeProjection(host) {
  if (host.parentElement?.classList.contains("airi-code-frame")) {
    host.classList.add("airi-code-surface");
    return host.parentElement;
  }
  const frame = document.createElement("div");
  frame.className = "airi-code-frame";
  wrapSearchPresentation(host, frame);
  host.classList.add("airi-code-surface");
  return frame;
}
export function prepareCodeProjections(root) {
  const nodes = [...(root.querySelectorAll?.("pre[data-code-artifact]") ?? [])];
  if (root.matches?.("pre[data-code-artifact]")) nodes.unshift(root);
  for (const host of nodes)
    if ([...host.children].some((node) => node.tagName === "CODE")) wrapCodeProjection(host);
}

/** Monaco uses integral line heights; the static mirror must reserve the same
 * line grid even though it never creates an editor or a source model. */
export function codeLineMetrics(css, ratio) {
  const fontSize = parseFloat(css.fontSize) || 13;
  const lineRatio = ratio ?? (parseFloat(css.lineHeight) || fontSize * 1.6) / fontSize;
  return { fontSize, lineRatio, lineHeight: Math.round(fontSize * lineRatio) };
}
const nativeCodeGrids = new WeakMap();
export function layoutCodeProjections(root, { typographyOnly = false } = {}) {
  const layouts = [];
  for (const host of (Array.isArray(root) ? root : [root]).flatMap((node) => [
    ...node.querySelectorAll("pre.airi-code-surface"),
  ])) {
    const code = [...host.children].find((node) => node.tagName === "CODE");
    if (!code) continue;
    const ratio = Number(host.dataset.codeLineRatio) || undefined;
    // The native rule is expressed in the code box's own em. A reader font
    // transaction changes that em without needing a second style/layout read.
    // A normal layout call still rediscovers authored display and line metrics.
    const saved = nativeCodeGrids.get(code);
    if (
      typographyOnly &&
      saved?.host === host &&
      saved.ratio === ratio &&
      host.style.lineHeight === saved.hostLineHeight &&
      code.style.lineHeight === saved.codeLineHeight
    )
      continue;
    // Once the native ratio is known, CSS can keep the integral editor grid as
    // fonts change. Reading every code subtree here defeats content-visibility
    // and forces an old grid layout before writing the new one.
    const css = getComputedStyle(code),
      lineRatio = ratio ?? codeLineMetrics(css).lineRatio;
    // A block code box owns its line formatting context. Inline author code
    // still shares <pre>'s strut, so retain the existing measured path there.
    const lineHeight =
      css.display === "block" && CSS.supports("line-height", "round(nearest, 1em, 1px)")
        ? null
        : codeLineMetrics(css, lineRatio).lineHeight;
    layouts.push({ host, code, lineRatio, lineHeight });
  }
  for (const { host, code, lineRatio, lineHeight } of layouts) {
    host.dataset.codeLineRatio = String(lineRatio);
    if (lineHeight !== null) {
      host.style.lineHeight = lineHeight + "px";
      nativeCodeGrids.delete(code);
      continue;
    }
    // The code's own em also covers an author font size differing from <pre>.
    // A zero parent strut lets that block code grid determine the height.
    host.style.lineHeight = "0px";
    code.style.lineHeight = `round(nearest, calc(1em * ${lineRatio}), 1px)`;
    nativeCodeGrids.set(code, {
      host,
      ratio: lineRatio,
      hostLineHeight: host.style.lineHeight,
      codeLineHeight: code.style.lineHeight,
    });
  }
}
