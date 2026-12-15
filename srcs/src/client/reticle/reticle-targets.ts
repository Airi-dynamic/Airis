import {
  excerptChrome,
  excerptEditorControl,
  excerptOverlay,
  readerCodeExcerpt,
} from "../code/excerpt-interaction";
import { reticleTargetRect } from "./reticle-target-geometry";

/* 链接、控件和媒体保留独立落点。正文内的排印标记跟随段落。 */
const VISUAL_LABEL = "[data-reader-cv-label]";
const FINE = [
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "output",
  "[role=button]",
  "code:not(pre code)",
  "strong",
  "em",
  "mark",
  "kbd",
  "samp",
  "abbr",
  "time",
  "img",
  "svg",
  "canvas",
  "video",
  "audio",
  "iframe",
].join(",");
const TEXT = "p, li, td, th, dt, dd, figcaption, caption, legend, address";
const COARSE = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "table",
  ".custom-block",
  "blockquote",
  "figure",
  "summary",
  "details",
  "dl",
  "ol",
  "ul",
  "hr",
].join(",");

/* callchain / ownership / swimlane 定制块：行容器（summary / li.xt-node /
   sw-r）都是满宽块级元素，直接框会得到一条与内容不符的横向长条。
   块内只有两档：命中原子内容元素 → 框它；其余（行空白 / 连线区 / 三角 /
   块级留白）→ 框整个图块。绝不停在行容器上。 */
const XT_ATOM = [
  ".xt-code",
  ".xt-prose",
  ".xt-cond",
  ".xt-ret",
  ".xt-type",
  ".xt-file",
  ".xt-loc",
  ".xt-note",
  ".own-badge",
  ".xt-rpc",
  ".xt-band",
  ".xt-wave",
  ".sw-step",
  ".sw-note",
  ".sw-state",
  ".sw-mlabel",
  ".sw-msg",
  ".sw-lane-card",
  ".sw-loop-tag",
  ".sw-loop-exit",
  ".sw-gap-label",
  ".tl-t",
  ".tl-detail",
  ".tl-phase",
  ".tl-branch",
  ".bl-strip",
  ".bl-row",
  ".bl-total",
  ".bl-group-head",
  ".mx-colhead",
  ".mx-rowhead",
  ".mx-cell",
  ".ch-step",
  ".ch-link-label",
  ".ch-span-label",
  ".ch-path-title",
  ".ch-link-hit",
  ".ch-span-hit",
  ".gg-card",
  ".gg-item",
  ".gg-span",
  ".gg-axis-head",
  ".gm-name",
  ".gm-row",
  ".gm-op",
  ".own-tree-title",
  ".lg-sample",
  ".lg-desc",
  ".cb-guide > summary",
  ".cb-head",
].join(",");

/* 各种图形 DSL 的节点、标签和卡片均是视觉上的独立对象。旧逻辑只将
   `.custom-block.xt` 细分，其他图块只能框住整张图；统一的原子表让每个
   已渲染的语义图元都有可锁定的落点，边线或空白仍回退到整个图块。 */
const CUSTOM_ATOM = [
  XT_ATOM,
  /* filetree 的行由多个独立可视列与一个折叠拨片组成。过去这里只命中
     通用 xt-type，标签、类型徽标、说明、来源和拨片都会退回整张图。 */
  ".ft-kind",
  ".ft-label",
  ".ft-type",
  ".ft-description",
  ".xt-tree-comment",
  ".xt-tree-structural",
  ".xt-tree-sources",
  ".filetree .xt-tgl",
  ".filetree .ft-row",
  ".gx-node",
  ".gx-elabel",
  ".gx-legend-item",
  ".sc-state",
  ".sc-edge-label",
  ".sc-legend-item",
  ".fd-node",
  ".fd-label",
  ".fd-detail",
  ".tp-node",
  ".tp-port",
  ".tp-elabel",
  ".bl-seg",
  ".bl-row",
  ".bl-group-head",
  ".mx-colhead",
  ".mx-rowhead",
  ".mx-cell",
  ".ch-step",
  ".ch-link-label",
  ".ch-span-label",
  ".ch-path-title",
  ".ch-link-hit",
  ".ch-span-hit",
  ".gg-card",
  ".gg-item",
  ".gg-span",
  ".gg-axis-head",
  ".gm-name",
  ".gm-row",
  ".gm-op",
  // ELK Diagram 的节点、连线标签和分组都在绝对定位的 stage 中；若不在
  // 原子表里，命中其内部 span 时会退回到整张图，继而被过大 ROI 保护丢弃。
  ".dg-node",
  ".dg-node-label",
  ".dg-port",
  ".dg-node-details",
  ".dg-edge-label",
  ".dg-group",
  ".dg-group > span",
  ".dg-edge-hit",
].join(",");

const CUSTOM_CONTROL = [
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "output",
  "[role=button]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");
const CUSTOM_STRUCTURE = [
  "script",
  "style",
  "template",
  "details",
  "summary",
  "ul",
  "ol",
  "li",
  ".xt-scroll",
  ".xt-root",
  ".xt-children",
  ".xt-node",
].join(",");
const pickCustomVisual = (
  start: Element,
  block: Element,
  allowDiagramBackground: boolean,
): Element | null => {
  const atom = start.closest(CUSTOM_ATOM);
  /* ft-row 是行内空白的最终兜底，不能先于未来新增的未知子图元返回。 */
  if (atom && block.contains(atom) && !atom.matches(".filetree .ft-row")) return atom;
  const control = start.closest(CUSTOM_CONTROL);
  const diagramViewport = !allowDiagramBackground && start.closest(".dg-viewport");
  if (
    control &&
    block.contains(control) &&
    (!diagramViewport || (control !== diagramViewport && diagramViewport.contains(control))) &&
    !control.matches(CUSTOM_STRUCTURE) &&
    !control.matches(".filetree .ft-row")
  )
    return control;
  // The camera and its sizing layers can fill the viewport. There is no
  // diagram object to track on their empty canvas.
  if (diagramViewport) return null;
  /* DSL 会继续增加新的渲染图元，不能再要求 CV 同步维护一份完整类名清单。
     从真实命中节点向上寻找第一个有面积的非结构元素：span/i/SVG 图元可被
     单独锁定，而 ul/details/滚动器等布局骨架不会抢走目标。 */
  for (let el: Element | null = start; el && el !== block; el = el.parentElement) {
    if (el.matches(CUSTOM_STRUCTURE)) continue;
    const rect = reticleTargetRect(el);
    if (rect.width < 1 || rect.height < 1) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") continue;
    return el;
  }
  return atom && block.contains(atom) ? atom : block;
};

/* 最后一层兜底不能停在 html/body/正文列等页面壳；除此以外，命中点向上
   找到的第一个确实绘制在屏幕上的元素都可作为 ROI。这样目录徽标、普通
   span/div、符号说明、提示条等未被枚举的新控件也不会变成“无法锁定”的死角。 */
const PAGE_SHELL = [
  "html",
  "body",
  "main",
  "article",
  ".app-shell",
  ".layout",
  ".content",
  ".content-wrap",
  ".main-content",
  ".page",
  ".page-main",
  ".article-content",
  ".content-shard",
  ".reader-section",
  ".section-body",
].join(",");
const pickVisibleFallback = (start: Element): Element | null => {
  for (let el: Element | null = start; el && el !== document.body; el = el.parentElement) {
    if (el.matches(PAGE_SHELL)) continue;
    const style = getComputedStyle(el);
    const rect = reticleTargetRect(el);
    if (style.display === "none" || style.visibility === "hidden" || rect.width < 1 || rect.height < 1)
      continue;
    // 过滤唯一仍可能覆盖整页的布局包装器，保留正常的全宽标题、来源栏和图块。
    if (rect.width > innerWidth * 0.98 && rect.height > innerHeight * 0.98) continue;
    return el;
  }
  return null;
};

/* 折叠栏和标题可以包含自己的文字图元。命中子元素时优先沿 DOM 查找
   有文字的部件，容器的留白仍由容器接管。这里不测量布局骨架。 */
const pickNestedText = (start: Element, container: Element): Element | null => {
  for (let el: Element | null = start; el && el !== container; el = el.parentElement) {
    if (!(el instanceof HTMLElement) || el.matches(PAGE_SHELL)) continue;
    for (const child of el.childNodes) {
      if (child instanceof Text && /\S/u.test(child.data)) return el;
    }
  }
  return null;
};

/* 代码上下文是由来源条、折叠栏、三段语义区和源码组成的一张复合卡片。
   两级粒度缺一不可：命中标签、文本、内联代码和按钮时框住这些低级可见
   元素；结构化关系中的项目、结果情形与共同约束也都是独立 ROI；
   命中留白、边框或连接区域时才框住最近的结构容器。源码仍保留 pre 粒度。 */
const pickSourceContext = (start: Element): Element | null => {
  const component = start.closest(".source-context");
  if (!component) return null;
  const code = start.closest("pre");
  if (code && component.contains(code)) return code;
  const fine = start.closest(FINE);
  if (fine && component.contains(fine)) return fine;
  // 结构化项目使用语义化 li；项目与结果标题必须先于通用 li 文本命中，
  // 否则标题会被祖先列表项扩大成整张卡片。
  const contextAtom = start.closest(
    ".ctx-source-label, .ctx-path, .ctx-range, .ctx-symbol-label, .ctx-symbol-name, " +
      ".ctx-phase-title, .ctx-phase-caption, " +
      ".ctx-context-item-title, .ctx-case-kind, .ctx-case-title, .ctx-common-title, " +
      ".dsl-detail-row, .dsl-detail-pin",
  );
  if (contextAtom && component.contains(contextAtom)) return contextAtom;
  const text = start.closest(TEXT);
  // context 的正文可能本来就较长；在这里文本本身仍是需要可锁定的内容，
  // 不沿用通用规则对段落高度的限制。
  if (text && component.contains(text)) return text;
  return (
    start.closest(".dsl-detail-popover") ??
    start.closest(".ctx-context-item-card") ??
    start.closest(".ctx-context-item") ??
    start.closest(".ctx-case") ??
    start.closest(".ctx-common") ??
    start.closest(".ctx-overview-card") ??
    start.closest(".ctx-collection-list") ??
    start.closest(".ctx-case-list") ??
    start.closest(".ctx-phase") ??
    start.closest(".ctx-toolbar") ??
    start.closest(".ctx-foot") ??
    start.closest(".ctx-source") ??
    component
  );
};

export const onCodeControl = (target: Element | null, node: Element | null) => {
  const pre = readerCodeExcerpt(target);
  return pre && (excerptOverlay(node, pre) || excerptEditorControl(node, pre));
};

/** Resolve the semantic target. Keep the current owner when a header,
 * portal or editor widget is part of its excerpt. */
export function pickReticleTarget(
  start: Element | null,
  target: Element | null,
  article: HTMLElement | null | undefined,
  allowDiagramBackground = false,
): Element | null {
  if (!start || start.closest("#reader-settings,.reader-project-details")) return null;
  const activeExcerpt = readerCodeExcerpt(target);
  if (activeExcerpt && excerptOverlay(start, activeExcerpt)) return target;
  if (start.closest("[data-code-overlay-owner],#airi-monaco-overlays")) return null;
  if (activeExcerpt && excerptChrome(start, activeExcerpt)) return target;
  // The static projection and Monaco's code, gutter and local controls all
  // belong to one excerpt, even when the hit token contains an icon or label.
  const frame = start.closest(".airi-code-frame");
  const pre = readerCodeExcerpt(frame?.querySelector(":scope > pre[data-code-surface=editor]") ?? null);
  if (pre) return pre === activeExcerpt ? target : pre;
  // A shard's horizontal gutter can receive the hit outside its inset block.
  // Use the actual frame when that shard contains a single reader block.
  if (start.classList.contains("content-shard")) {
    const block = start.firstElementChild;
    return start.childElementCount === 1 &&
      block?.matches(".custom-block, .reader-block-shell, .source-context, .review-diff")
      ? block
      : null;
  }
  /* 顶栏也是完整的可见交互区域。其控件内通常命中 svg/path；先提升到控件
       本身，避免只框住一小段图标。品牌、面包屑和普通文字仍由后续通用拾取
       精确落到各自的可见元素。顶栏收起后，隐藏目标由 update 统一释放。 */
  if (start.closest(".topbar, .tb-restore")) {
    const control = start.closest(
      "a, button, summary, input, select, textarea, label, output, [role=button]",
    );
    if (control) return control;
  }
  const minimapHandle = start.closest("[data-minimap-handle]");
  if (minimapHandle) return minimapHandle;
  // Renderers can give an icon and its value a single visual identity.
  const visualLabel = start.closest(VISUAL_LABEL);
  if (visualLabel) return visualLabel;
  const fine = start.closest(FINE);
  const paragraph = start.closest("p");
  if (
    paragraph &&
    article?.contains(paragraph) &&
    (!fine ||
      !paragraph.contains(fine) ||
      (fine.matches("strong,em,mark,abbr") && !fine.closest("a,button,label,code,kbd,samp,[role=button]")))
  )
    return paragraph;
  const sourceContext = pickSourceContext(start);
  if (sourceContext) return sourceContext;
  const block = start.closest(".custom-block");
  if (block) return pickCustomVisual(start, block, allowDiagramBackground);
  if (fine) return fine;
  const container = start.closest(COARSE);
  const text = start.closest(TEXT);
  /* 不在拾取热路径读取 offsetHeight。长段落是否过大由 update 已有的唯一
       DOMRect 判断兜底；普通段落直接成为目标，避免 hover 时强制布局。 */
  if (text && (!container || container.contains(text))) return text;
  if (!container) return pickVisibleFallback(start);
  if (container.matches("pre")) return container;
  return pickNestedText(start, container) ?? container;
}

export const labelFor = (el: Element): string => {
  if (el.hasAttribute("data-minimap-handle")) return el.getAttribute("aria-label") ?? "阅读位置";
  const visualLabel = el.getAttribute("data-reader-cv-label");
  if (visualLabel) return visualLabel;
  const excerpt = readerCodeExcerpt(el);
  if (excerpt) return excerpt.dataset.language || "code";
  if (el.classList.contains("ctx-collection-list")) return "context relation collection";
  if (el.classList.contains("ctx-context-item")) return "context relation item";
  if (el.classList.contains("ctx-context-item-card")) return "context relation card";
  if (el.classList.contains("ctx-overview-card")) return "context overview";
  if (el.classList.contains("ctx-case-list")) return "context cases";
  if (el.classList.contains("ctx-case")) return "context case";
  if (el.classList.contains("ctx-common")) return "context common rule";
  if (el.classList.contains("ctx-phase")) {
    if (el.classList.contains("ctx-phase--external_entry")) return "context external entry";
    if (el.classList.contains("ctx-phase--upstream")) return "context upstream";
    if (el.classList.contains("ctx-phase--overview")) return "context overview";
    if (el.classList.contains("ctx-phase--downstream")) return "context downstream";
    if (el.classList.contains("ctx-phase--external_exit")) return "context external exit";
    return "context phase";
  }
  if (el.classList.contains("ctx-toolbar")) return "context toolbar";
  if (el.classList.contains("ctx-foot")) return "context footer";
  if (el.classList.contains("ctx-source")) return "source";
  if (el.classList.contains("source-context")) return "source context";
  /* 语义图的图元各自对应一个读者可命名的对象；标注写“连线标签”“节点”，
     而不是 dg-edge-label 这类只对样式和脚本有意义的类名。 */
  if (el.matches("[data-dg-edge-label], .dg-edge-label, .dg-edge-text, .dg-edge-guard, .dg-edge-effect"))
    return "edge label";
  if (
    el.matches("[data-dg-node], .dg-node, .dg-node-label, .dg-node-head, .dg-node-heading, .dg-node-titles")
  )
    return "node";
  if (el.matches(".dg-node-details")) return "node details";
  if (el.matches(".dg-port")) return "port";
  if (el.matches("[data-dg-group], .dg-group")) return "group";
  if (el.matches(".dg-edge-hit")) return "edge";
  if (el.closest(".dg-group")) return "group label";
  if (el.closest(".dg")) return "diagram";
  if (el.classList.contains("custom-block")) {
    for (const k of ["callchain", "swimlane", "ownership"]) {
      if (el.classList.contains(k)) return k;
    }
    return "block";
  }
  // 定制块内的原子元素：用类名当 CV 标签（xt-code / sw-step / own-badge …）
  for (const c of el.classList) {
    if (/^(xt|sw|own|cb|tl|sc|bl|mx|gx|tp|ch|gg|gm|fd|dg|ctx)-/.test(c)) return c;
  }
  return el.tagName.toLowerCase();
};

// Controls retain their own pointer capture and native default actions. CV only
// observes the gesture. A captured custom control can opt in without a CSS list.
export const pressControlFor = (origin: Element | null): Element | null => {
  const thumb = origin?.closest(".region-scrollbar-thumb");
  if (thumb) return thumb;
  const control = origin?.closest(
    [
      "button",
      "input",
      "select",
      "textarea",
      "a[href]",
      "summary",
      "label",
      "[contenteditable]:not([contenteditable=false])",
      "[draggable=true]",
      "[role=button]",
      "[role=slider]",
      "[role=scrollbar]",
      "[role=separator]",
      "[role=spinbutton]",
      "[role=combobox]",
      "[role=switch]",
      "[role=checkbox]",
      "[role=radio]",
      "[role=tab]",
      "[role=menuitem]",
      ".reader-sash",
      ".divider .handle",
    ].join(","),
  );
  if (control instanceof HTMLLabelElement && control.control) return control.control;
  return control?.querySelector(".region-scrollbar-thumb") ?? control ?? null;
};
