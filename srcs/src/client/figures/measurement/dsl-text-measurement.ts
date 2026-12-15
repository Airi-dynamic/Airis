import { generatedContentText } from "../../../shared/text-width.mjs";
import { TextMeasurementCache } from "./text-measurement-cache";
export type LayoutMutation = () => void;

// A measurement resumes its parent only after the child's width is known.
// Keep that suspended traversal on the heap: valid nested inline expressions
// must not consume one JavaScript call frame per element.
function measureTree<Work>(root: Work, visit: (work: Work) => Generator<Work, number, number>): number {
  const pending = [visit(root)];
  let width = 0;
  while (pending.length) {
    const step = pending.at(-1)!.next(width);
    if (step.done) {
      pending.pop();
      width = step.value;
    } else {
      pending.push(visit(step.value));
      width = 0;
    }
  }
  return width;
}

export function createDslTextMeasurement(ctx: CanvasRenderingContext2D) {
  const fontOf = (style: CSSStyleDeclaration): string =>
    `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  /* 同一段文字会被自然宽度与分段抽样各测一次，`::` `// ` 这类片段在一块里
     重复成百次。键里带上文字长度消歧：只用单个分隔符时，
     font="A"/text="B C" 与 font="A B"/text="C" 会撞键并返回错宽度。 */
  const measureCache = new TextMeasurementCache();
  const inkWidth = (text: string, font: string): number => {
    if (!text) return 0;
    return measureCache.measure(text, font, () => {
      ctx.font = font;
      return ctx.measureText(text).width;
    });
  };
  const letterSpacingWidth = (text: string, style: CSSStyleDeclaration): number => {
    const spacing = Number.parseFloat(style.letterSpacing) || 0;
    if (!spacing) return 0;
    let count = 0;
    for (const _character of text) count++;
    return count * spacing;
  };

  /**
   * 伪元素生成的文字，按伪元素自己的字体测量。
   *
   * `content: "// "` 这类前缀不在 `textContent` 里，canvas 测不到，却真实
   * 占据列宽，而且常与正文异体（等宽前缀配无衬线正文）。漏掉它，分配器就会
   * 以为放得下而浏览器实际折行 —— 旧的等比压缩把列抬升到可读下限，虚高刚好
   * 掩盖了这处漏测，去掉抬升后它才显形。
   *
   * 判据在 `generatedContentText`（共享、纯函数、已单测）：这里只负责取
   * 计算样式并把结果配上字体。
   */
  const pseudoText = (
    el: HTMLElement,
    place: "::before" | "::after",
  ): { text: string; font: string; box: number; spacing: number } | null => {
    const style = getComputedStyle(el, place);
    const text = generatedContentText(style.content, style);
    const box = [
      style.marginLeft,
      style.marginRight,
      style.paddingLeft,
      style.paddingRight,
      style.borderLeftWidth,
      style.borderRightWidth,
    ].reduce((sum, value) => sum + (Number.parseFloat(value) || 0), 0);
    return text
      ? {
          text,
          font: fontOf(style),
          box,
          spacing: letterSpacingWidth(text, style),
        }
      : null;
  };
  const PSEUDO_PLACES = ["::before", "::after"] as const;
  const pseudoInk = (el: HTMLElement): number =>
    PSEUDO_PLACES.reduce((sum, place) => {
      const pseudo = pseudoText(el, place);
      // Inline generated glyphs own margins and borders too. Omitting the
      // unwind triangle's margin forced a fitting sentence's last character
      // onto a second line despite ample remaining viewport space.
      return pseudo ? sum + inkWidth(pseudo.text, pseudo.font) + pseudo.box + pseudo.spacing : sum;
    }, 0);
  /**
   * 参与 `gap` 结算的**盒**数量。
   *
   * `gap` 按相邻 item 之间的缝隙计费，而 flex/grid 容器里带内容的伪元素**就是**
   * 一个 item —— 它自己占一个盒、右侧也照付一道 gap。只数真实子元素就会每个
   * 这样的伪元素少算一道：ownership 的原子类型标签是 `inline-flex`，`::before`
   * 那个「→」加上 `gap: 6px` 与唯一的 `.xt-type-value` 并排，实测按子元素数算
   * 得 114px，真实自然宽 120px，正好差这 6px。
   *
   * 非 flex/grid 容器里伪元素只是行内内容、不吃 gap（那里 `gap` 本身也解析不出
   * 长度），所以判据绑在容器的 `display` 上，与类名和具体伪元素无关。
   */
  const gapItemCount = (el: HTMLElement, style: CSSStyleDeclaration, children: number): number => {
    if (!/(flex|grid)$/u.test(style.display)) return children;
    return children + PSEUDO_PLACES.filter((place) => pseudoText(el, place)).length;
  };
  /**
   * 水平方向**压不掉**的那圈框：`padding` 与 `border`。
   *
   * `box-sizing: border-box` 下内容盒可以压到 0，这圈不会跟着消失。凡是「按内容
   * 算出一个宽度再写回去」的地方都要把它单独算清，否则写回的宽度与浏览器实际
   * 收的宽度就差这一圈。
   */
  const horizontalBoxOf = (style: CSSStyleDeclaration): number =>
    [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth].reduce(
      (sum, value) => sum + (Number.parseFloat(value) || 0),
      0,
    );

  const graphicWidth = (style: CSSStyleDeclaration): number =>
    (Number.parseFloat(style.width) || 0) +
    (style.boxSizing === "border-box" ? 0 : horizontalBoxOf(style)) +
    (Number.parseFloat(style.marginLeft) || 0) +
    (Number.parseFloat(style.marginRight) || 0);

  // Measure each text run with its actual inherited font. A prose paragraph
  // can contain monospace code, badges and operators; using the parent's font
  // for textContent underestimates precisely the mixed labels we lay out.
  function* measureInk({
    element,
    style,
  }: {
    element: HTMLElement;
    style: CSSStyleDeclaration;
  }): Generator<{ element: HTMLElement; style: CSSStyleDeclaration }, number, number> {
    if (style.display === "none") return 0;
    // A declared drawing owns its entire subtree; descendants must not be
    // counted again. SVG children otherwise contribute their actual CSS size.
    const drawing = Number.parseFloat(style.getPropertyValue("--xt-drawn-width"));
    if (Number.isFinite(drawing)) return drawing;
    // Fixed inline ink boxes (SVG-backed glyphs) are atomic, not text columns.
    if (element.dataset.dslInlineBox)
      return Math.max(
        0,
        (Number.parseFloat(style.width) || 0) -
          (style.boxSizing === "border-box" ? horizontalBoxOf(style) : 0),
      );
    let width = pseudoInk(element);
    const column = /flex$/u.test(style.display) && style.flexDirection.startsWith("column");
    const addWidth = (value: number) => {
      width = column ? Math.max(width, value) : width + value;
    };
    let items = 0;
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.textContent ?? "";
        addWidth(inkWidth(value, fontOf(style)) + letterSpacingWidth(value, style));
        if (value.trim()) items++;
      } else if (node instanceof HTMLElement) {
        const childStyle = getComputedStyle(node);
        if (childStyle.display === "none") continue;
        const ink = (yield { element: node, style: childStyle }) + horizontalBoxOf(childStyle);
        const minimum = /^\d+(?:\.\d+)?px$/u.test(childStyle.minWidth) ? parseFloat(childStyle.minWidth) : 0;
        const fixed =
          childStyle.flexShrink === "0" && /^\d+(?:\.\d+)?px$/u.test(childStyle.flexBasis)
            ? parseFloat(childStyle.flexBasis)
            : 0;
        addWidth(
          Math.max(ink, minimum, fixed) +
            (parseFloat(childStyle.marginLeft) || 0) +
            (parseFloat(childStyle.marginRight) || 0),
        );
        items++;
      } else if (node instanceof SVGElement && getComputedStyle(node).display !== "none") {
        addWidth(graphicWidth(getComputedStyle(node)));
        items++;
      }
    }
    if (!column && /(flex|grid)$/u.test(style.display)) {
      const gap = Number.parseFloat(style.columnGap || style.gap) || 0;
      width += Math.max(0, gapItemCount(element, style, items) - 1) * gap;
    }
    return width;
  }
  const textWidth = (el: HTMLElement, style = getComputedStyle(el)): number =>
    Math.ceil(measureTree({ element: el, style }, measureInk));
  const columnWidth = (root: Element, selector: string, min: number, max: number, pad = 18): number => {
    let maximum = -Infinity,
      found = false;
    for (const element of root.querySelectorAll<HTMLElement>(selector))
      if (element.textContent?.trim() && getComputedStyle(element).visibility !== "hidden") {
        maximum = Math.max(maximum, textWidth(element));
        found = true;
      }
    return found ? Math.max(min, Math.min(max, maximum + pad)) : 0;
  };
  const boxTextWidth = (el: HTMLElement, includeHidden = false): number => {
    function* measureBox(element: HTMLElement): Generator<HTMLElement, number, number> {
      const style = getComputedStyle(element);
      const horizontalBox = horizontalBoxOf(style);
      /* 来源组由多个真实子盒组成，逐个按自己的字体测量，保留徽章与间隙。 */
      if (
        element.classList.contains("dsl-inline-sources") ||
        element.classList.contains("dsl-inline-source")
      ) {
        const visibleChildren = [...element.children]
          .filter((child): child is HTMLElement => child instanceof HTMLElement)
          .filter((child) => includeHidden || getComputedStyle(child).visibility !== "hidden");
        const gap = Number.parseFloat(style.columnGap || style.gap) || 0;
        const gaps = Math.max(0, gapItemCount(element, style, visibleChildren.length) - 1) * gap;
        let width = horizontalBox;
        for (const child of visibleChildren) width += yield child;
        return width + gaps;
      }
      /* 注释常由“普通文本 + 行内 code + 普通文本”组成。必须按父元素完整
         textContent 测量，不能只累加子标签而漏掉两个文本节点。
         这里**不能**退回读 `getBoundingClientRect()`：本函数求的是「内容想要多宽」，
         而 rect 是「上一轮给了多宽」。凡是列宽受本函数结果反过来约束的元素，读 rect
         就把测量变成自我实现 —— ownership 的原子类型标签带 `max-width: 100%`，折过
         一次行后 rect 恒等于上一轮分到的列宽（实测 110px），于是自然宽读成 110、
         `shrink: "atomic"` 据此把 `lo`/`hi` 双双钉在 110，下一轮照旧折行，永不回弹
         （真实自然宽 120px）。空文本时没有这层反馈，才可以用 rect 兜底。 */
      const text = element.textContent?.trim() ?? "";
      return text ? textWidth(element, style) + horizontalBox : element.getBoundingClientRect().width;
    }
    return measureTree(el, measureBox);
  };
  // Adjacent tokens stay on one line until a real whitespace/wbr boundary.
  // Measuring only the largest identifier loses its attached "(" or "::".
  const minimumInlineWidth = (element: HTMLElement): number => {
    let run = 0,
      maximum = 0,
      insets = 0;
    const split = () => {
      maximum = Math.max(maximum, run + insets);
      run = 0;
    };
    function* visit(node: Node): Generator<Node, number, number> {
      if (node instanceof HTMLElement) {
        if (node.tagName === "WBR" || node.tagName === "BR") {
          split();
          return 0;
        }
        const style = getComputedStyle(node);
        if (style.display === "none") return 0;
        if (
          node.dataset.dslInlineBox ||
          Number.isFinite(Number.parseFloat(style.getPropertyValue("--xt-drawn-width"))) ||
          (node !== element && style.whiteSpace === "nowrap")
        ) {
          run += boxTextWidth(node);
          return 0;
        }
        const block = node !== element && /^(block|flex|grid|table)/u.test(style.display);
        const inset = node === element ? 0 : horizontalBoxOf(style);
        if (block) split();
        insets += inset;
        for (const child of node.childNodes) yield child;
        maximum = Math.max(maximum, run + insets);
        insets -= inset;
        if (block) split();
        else run += inset;
      } else if (node instanceof SVGElement) {
        const style = getComputedStyle(node);
        if (style.display !== "none") run += graphicWidth(style);
      } else if (node.nodeType === Node.TEXT_NODE) {
        const style = getComputedStyle(node.parentElement!);
        for (const [part] of (node.textContent ?? "").matchAll(/\s+|[\u3400-\u9fff]|[^\s\u3400-\u9fff]+/gu)) {
          if (/^\s+$/u.test(part)) {
            split();
            continue;
          }
          const width = inkWidth(part, fontOf(style)) + letterSpacingWidth(part, style);
          run += width;
          if (/^[\u3400-\u9fff]$/u.test(part)) split();
        }
      }
      return 0;
    }
    measureTree<Node>(element, visit);
    split();
    return Math.ceil(maximum + horizontalBoxOf(getComputedStyle(element)) + pseudoInk(element));
  };
  const elementColumnWidth = (root: Element, selector: string, min: number, max: number, pad = 0): number => {
    let maximum = -Infinity,
      found = false;
    for (const element of root.querySelectorAll<HTMLElement>(selector))
      if (element.textContent?.trim() && getComputedStyle(element).visibility !== "hidden") {
        maximum = Math.max(maximum, boxTextWidth(element));
        found = true;
      }
    return found ? Math.max(min, Math.min(max, maximum + pad)) : 0;
  };
  return {
    textWidth,
    columnWidth,
    boxTextWidth,
    minimumInlineWidth,
    elementColumnWidth,
    horizontalBoxOf,
    clearFontMeasurements: () => measureCache.clear(),
  };
}
export type DslTextMeasurement = ReturnType<typeof createDslTextMeasurement>;
