/** Optical alignment depends on the font actually used on this platform.
 * Observe mounted reading rows and short labels; measure after fonts/layout
 * settle, never during the pointer/CV animation loop. */
import { createViewportIndex } from "../../virtual/viewport-index";
import { readerLayoutChangesGeometry } from "../../reading/layout/reader-geometry";
import { activeReadingSurface } from "../reader-surface";
import { isMountedFoldToggle } from "../../reading/windows/shard-fold-state";

const staticPreparations = new WeakMap<HTMLElement, () => void>();

export function initReaderTypography(
  root: HTMLElement,
  options: { staticRender?: boolean; staticRoots?: HTMLElement[] } = {},
): void {
  const staticRoots = options.staticRoots ?? [root];
  if (options.staticRender) for (const owner of staticRoots) staticPreparations.get(owner)?.();
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return;
  const rowSelector = [
    ".ctx-source,.ctx-location,.ctx-symbol,.ctx-symbols,.ctx-phase-head,.ctx-card-summary,.ctx-collapse,.reader-block-toggle,.cb-head,.cb-head-title,.dsl-detail-popover .dsl-detail-row",
    ".structured-section,.section-heading-row,.section-title-line,.section-identity,.section-symbol-row,.section-source-row,.section-identity-field,.section-symbols,.section-files,.section-source-pair,.section-source-comment,.section-lines",
    ".xt-main,.xt-tree-primary,.xt-row,.dsl-inline-source,.lg-row,.ch-step,.ch-link-label,.tl-multi-row,.tl-lane-heads,.bl-row,.gm-name,.xt-rpc,.tl-moment,.tl-lane-head,.bl-compose-row,.bl-unit-head,.xt-tree-comment,.dg-node-head,.dg-node-heading,.dg-edge-label,.af-toolbar,.af-node,.af-edge-label,.gt-track-name,.gt-tools,a.toc-structured-section,#topbar,.tb-brand,.tb-crumb,.dg-toolbar",
  ].join(",");
  const chipSelector =
    ".ctx-source-label,.ctx-range,.ctx-symbol-label,.ctx-symbol-name,.ctx-phase-index,.xt-loc,.xt-type,.xt-result,.own-badge,.sw-kind,.bl-size,.bl-mode-badge,.tl-t,.dg-port,.gg-name,.gg-value,.lg-hotrow,.mx-colhead,.tl-lane-head,.tl-lane-head code,.sw-mlabel,.sw-state,.sw-phase,.sw-lane-card,.sw-loop-tag,.sw-gap-label,.tl-multi-event,.tl-branch-mark,.ch-step,.bl-compose-target,.bl-seg-demo,.mx-colhead-demo,.mx-rowhead-demo,.bl-reserved-demo,.bl-unit-demo,.bl-compose-demo,.lg-sw-loop,.ch-span-label,.dg-toolbar button,#tb-version";
  const selector = rowSelector + "," + chipSelector;
  const visible = new Set<HTMLElement>(),
    observed = new Set<Element>();
  const pendingRows = new Set<HTMLElement>();
  // Rows keep their inline calibration after leaving the observer margin.
  // Re-entering without an invalidation would reset, re-measure and rewrite
  // the same values, forcing a full reader layout for an identical result.
  let aligned = new WeakSet<Element>();
  let fullAlignment = true,
    alignedWidth = 0;
  const offsets = new Map<HTMLElement | SVGSVGElement, string>();
  const rowOffsets = new Map<HTMLElement, number>();
  const padding = new Map<HTMLElement, [string, string]>();
  const styles = new Map<Element, CSSStyleDeclaration>();
  const clipping = new Map<Element, boolean>();
  const metrics = new Map<
    Element,
    {
      ink: number;
      base: number;
      rect: DOMRect;
      scale: number;
      size: number;
      family: string;
      parent: HTMLElement;
    }
  >();
  const styleOf = (node: Element) => {
    let style = styles.get(node);
    if (!style) {
      style = getComputedStyle(node);
      styles.set(node, style);
    }
    return style;
  };
  const rowChildren = (node: Element): HTMLElement[] =>
    [...node.children].flatMap((child) =>
      child instanceof HTMLElement
        ? styleOf(child).display === "contents"
          ? rowChildren(child)
          : [child]
        : [],
    );
  const clipped = (node: HTMLElement): boolean => {
    const cached = clipping.get(node);
    if (cached !== undefined) return cached;
    const value =
      (node.clientWidth <= 1 && node.clientHeight <= 1 && styleOf(node).overflow !== "visible") ||
      (!!node.parentElement && clipped(node.parentElement));
    clipping.set(node, value);
    return value;
  };
  const adjusted = (node: Element, metric: NonNullable<ReturnType<typeof metrics.get>>) => {
    let pending = 0;
    for (let at: HTMLElement | null = metric.parent; at && node.contains(at); at = at.parentElement)
      pending += rowOffsets.get(at) || 0;
    return {
      ...metric,
      ink: metric.ink + pending,
      base: metric.base + pending,
      rect: new DOMRect(metric.rect.x, metric.rect.y + pending, metric.rect.width, metric.rect.height),
    };
  };
  let frame = 0;
  const ink = (node: Element) => {
    const cached = metrics.get(node);
    if (cached) return adjusted(node, cached);
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let text: Text | null = null,
      largest = -1;
    const nominal = parseFloat(styleOf(node).fontSize) || 0;
    while (walker.nextNode()) {
      const candidate = walker.currentNode as Text,
        parent = candidate.parentElement;
      if (
        !candidate.textContent?.trim() ||
        !parent ||
        parent.closest("[hidden],.dsl-detail-description,.sr-only")
      )
        continue;
      const hidden = parent.closest("[aria-hidden=true]");
      if (
        hidden &&
        !(
          options.staticRender &&
          staticRoots.some((owner) => owner.contains(parent) && hidden.contains(owner))
        )
      )
        continue;
      const style = styleOf(parent);
      if (
        style.color === "rgba(0, 0, 0, 0)" ||
        (!options.staticRender && style.visibility === "hidden") ||
        !parent.getClientRects().length
      )
        continue;
      if (clipped(parent)) continue;
      const size = parseFloat(style.fontSize) || 0;
      if (size > largest) {
        text = candidate;
        largest = size;
      }
      if (largest >= nominal) break;
    }
    if (!text?.parentElement) return null;
    const style = styleOf(text.parentElement),
      start = text.data.search(/\S/);
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + 1);
    const rect = range.getClientRects()[0];
    if (!rect?.height) return null;
    // Small canvas TextMetrics round several bounds to whole pixels. Measure
    // at a larger size before converting back, so 12–18px controls do not
    // acquire a different optical baseline at each reader font scale.
    const precision = 16;
    context.font = `${style.fontStyle} ${style.fontWeight} ${parseFloat(style.fontSize) * precision}px ${style.fontFamily}`;
    const glyph = context.measureText(text.data[start]);
    const sample = text.data.slice(start).trim().slice(0, 24);
    const reference = context.measureText(
      /[⺀-鿿豈-﫿]/.test(sample) ? "中" : /[A-Za-z0-9]/.test(sample) ? "H" : text.data[start],
    );
    const scale = rect.height / ((glyph.fontBoundingBoxAscent + glyph.fontBoundingBoxDescent) / precision);
    // Inner rows are solved first. Compose their pending translations in memory
    // so a parent does not compensate for the same badge/text difference twice.
    const base = rect.top + (glyph.fontBoundingBoxAscent / precision) * scale;
    const metric = {
      ink:
        base -
        ((reference.actualBoundingBoxAscent - reference.actualBoundingBoxDescent) * scale) / (2 * precision),
      scale,
      base,
      rect,
      size: parseFloat(style.fontSize),
      family: style.fontFamily,
      parent: text.parentElement,
    };
    metrics.set(node, metric);
    return adjusted(node, metric);
  };
  const align = () => {
    frame = 0;
    rowOffsets.clear();
    const selected = fullAlignment ? new Set(visible) : new Set(pendingRows);
    // A newly mounted inner row can affect its containing row's optical anchor.
    for (const node of selected)
      for (let parent = node.parentElement; parent; parent = parent.parentElement)
        if (visible.has(parent)) selected.add(parent);
    const nodes = [...selected].filter(
      (node) => node.isConnected && visible.has(node) && !node.closest("[hidden]"),
    );
    pendingRows.clear();
    fullAlignment = false;
    alignedWidth = root.clientWidth;
    if (!nodes.length) return;
    for (const node of nodes) aligned.add(node);
    styles.clear();
    const reset = new Set<HTMLElement | SVGSVGElement>(nodes.flatMap((node) => [node, ...rowChildren(node)]));
    for (const node of reset)
      if (node.matches(".dsl-detail-pin")) {
        const icon = node.querySelector("svg");
        if (icon) reset.add(icon);
      }
    for (const [node, value] of offsets)
      if (reset.has(node)) {
        node.style.translate = value;
        offsets.delete(node);
      }
    for (const [node, [top, bottom]] of padding)
      if (reset.has(node)) {
        node.style.paddingTop = top;
        node.style.paddingBottom = bottom;
        padding.delete(node);
      }
    styles.clear();
    clipping.clear();
    metrics.clear();
    const boxEdits: [HTMLElement, number, number][] = [];
    for (const node of nodes.filter((node) => node.matches(chipSelector))) {
      const style = styleOf(node),
        box = node.getBoundingClientRect(),
        metric = ink(node);
      // A multiline annotation is a reading column, not a centered chip.
      if (
        !metric ||
        box.height / metric.scale > parseFloat(style.fontSize) * 3.2 ||
        ["baseline", "columns"].includes(style.getPropertyValue("--reader-align-role").trim())
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (
        [...range.getClientRects()].some(
          (r) => r.width > 1 && Math.abs(r.top - metric.rect.top) > metric.rect.height * 0.6,
        )
      )
        continue;
      const top = parseFloat(style.paddingTop) || 0,
        bottom = parseFloat(style.paddingBottom) || 0;
      const center =
        (box.top +
          parseFloat(style.borderTopWidth) * metric.scale +
          box.bottom -
          parseFloat(style.borderBottomWidth) * metric.scale) /
        2;
      const borders = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
      const lineHeight = parseFloat(style.lineHeight) || metric.rect.height / metric.scale;
      const slack = Math.max(0, box.height / metric.scale - borders - top - bottom - lineHeight);
      const offset = Math.max(-top, Math.min(bottom + slack, (center - metric.ink) / metric.scale));
      if (Math.abs(offset) > 0.1) boxEdits.push([node, top + offset, Math.max(0, bottom - offset)]);
    }
    for (const [node, top, bottom] of boxEdits) {
      padding.set(node, [node.style.paddingTop, node.style.paddingBottom]);
      node.style.paddingTop = top + "px";
      node.style.paddingBottom = bottom + "px";
    }
    if (boxEdits.length) {
      styles.clear();
      clipping.clear();
      metrics.clear();
    }
    const edits = rowOffsets;
    const iconEdits = new Map<SVGSVGElement, number>();
    const headerSizes: [HTMLElement, number][] = [];
    const headerCenters: [HTMLElement, number][] = [];
    const rows = nodes.filter((node) => node.matches(rowSelector));
    const depth = new Map(
      rows.map((node) => {
        let count = 0;
        for (let p = node.parentElement; p; p = p.parentElement) count++;
        return [node, count] as const;
      }),
    );
    rows.sort((a, b) => depth.get(b)! - depth.get(a)!);
    for (const row of rows) {
      if (styleOf(row).display === "contents") continue;
      if (row.matches(".reader-block-toggle")) {
        const shell = row.parentElement?.parentElement;
        if (
          shell?.classList.contains("reader-block-shell") &&
          shell.querySelector(":scope > .reader-block-tools")
        )
          headerSizes.push([shell, Number.parseFloat(styleOf(row).height) || row.offsetHeight]);
      }
      if (row.matches(".reader-block-toggle.cb-head")) {
        const title = row.querySelector(".cb-head-title"),
          shell = row.parentElement?.parentElement,
          metric = title && ink(title);
        if (shell && metric) {
          // The legend/source controls are siblings of the disclosure. Anchor
          // them and the fold mark to the title's first ink line, including
          // wrapped titles, instead of the center of the entire header.
          const box = row.getBoundingClientRect(),
            scale = box.height / Number.parseFloat(styleOf(row).height) || 1;
          headerCenters.push([shell, (metric.ink - box.top) / scale]);
        }
        continue;
      }
      const role = styleOf(row).getPropertyValue("--reader-align-role").trim();
      if (role === "columns") continue;
      if (role === "first-line-columns") {
        const fields = [...row.children]
          .filter((node): node is HTMLElement => node instanceof HTMLElement)
          .map((node) => ({ node, rect: node.getBoundingClientRect(), metric: ink(node) }))
          .filter((item) => item.metric);
        const first = fields[0];
        const parallel = first && fields.filter((item) => Math.abs(item.rect.top - first.rect.top) < 1);
        if (parallel && parallel.length > 1) {
          const center = Math.max(...parallel.map((item) => item.metric!.ink));
          for (const field of parallel) {
            const delta = center - field.metric!.ink;
            // Move both the name and value after their internal calibration.
            // Field borders, hit areas and multiline layout keep their geometry.
            for (const child of field.node.children)
              if (child instanceof HTMLElement && !/absolute|fixed/.test(getComputedStyle(child).position))
                edits.set(child, (edits.get(child) ?? 0) + delta);
          }
        }
        continue;
      }
      if (row.matches(".structured-section,.section-heading-row")) {
        const button = row.querySelector<HTMLElement>(":scope > .section-fold-toggle");
        const topic = row.querySelector(".section-topic");
        const mark = button?.querySelector("i");
        if (!button || !topic || !mark) continue;
        const title = ink(topic);
        const number = button.querySelector(".section-number");
        const rect = mark.getBoundingClientRect();
        const center = (number && ink(number)?.ink) ?? rect.top + rect.height / 2;
        if (title) edits.set(button, title.ink - center);
        continue;
      }
      const children = rowChildren(row)
        .filter(
          (node) =>
            !node.closest("[hidden]") &&
            !(node.closest("[aria-hidden=true]") && node.textContent?.trim()) &&
            (!/absolute|fixed/.test(styleOf(node).position) || node.classList.contains("xt-tree-sources")),
        )
        .map((node) => {
          const rect = node.getBoundingClientRect(),
            metric = ink(node),
            style = styleOf(node);
          const painted =
            style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
            style.backgroundImage !== "none" ||
            ["Top", "Right", "Bottom", "Left"].every(
              (side) =>
                parseFloat(style.getPropertyValue("border-" + side.toLowerCase() + "-width")) > 0 &&
                style.getPropertyValue("border-" + side.toLowerCase() + "-color") !== "rgba(0, 0, 0, 0)",
            );
          const range = document.createRange();
          range.selectNodeContents(node);
          const singleLine =
            !metric ||
            [...range.getClientRects()].every(
              (r) => r.width <= 1 || Math.abs(r.top - metric.rect.top) <= metric.rect.height * 0.6,
            );
          return {
            node,
            rect,
            metric,
            chip:
              !node.classList.contains("xt-tree-sources") &&
              (["object", "columns"].includes(style.getPropertyValue("--reader-align-role").trim()) ||
                (role === "bar" && !singleLine) ||
                (singleLine &&
                  painted &&
                  rect.height / (metric?.scale ?? 1) <= Math.max(40, parseFloat(style.fontSize) * 2.6))),
          };
        })
        .filter((item) => item.rect.width > 0 && item.rect.height > 0);
      const texts = children.filter((item) => item.metric && !item.chip);
      const anchor =
        texts.sort((a, b) => b.metric!.size - a.metric!.size)[0] ?? children.find((item) => item.metric);
      if (!anchor?.metric) continue;
      const bar = role === "bar",
        rowBox = row.getBoundingClientRect();
      const center = bar
        ? (rowBox.top + rowBox.bottom) / 2
        : anchor.chip
          ? (anchor.rect.top + anchor.rect.bottom) / 2
          : anchor.metric.ink;
      // Wrapped toolbar lines have independent centers. A second line must
      // never be pulled toward the midpoint of the whole header.
      const bands: { top: number; bottom: number; nodes: Set<HTMLElement> }[] = [];
      if (bar)
        for (const item of [...children].sort((a, b) => a.rect.top - b.rect.top)) {
          const band = bands.find(
            (band) =>
              Math.min(band.bottom, item.rect.bottom) - Math.max(band.top, item.rect.top) >=
              Math.min(band.bottom - band.top, item.rect.height) * 0.5,
          );
          if (band) {
            band.top = Math.min(band.top, item.rect.top);
            band.bottom = Math.max(band.bottom, item.rect.bottom);
            band.nodes.add(item.node);
          } else bands.push({ top: item.rect.top, bottom: item.rect.bottom, nodes: new Set([item.node]) });
        }
      for (const item of children) {
        if (item === anchor && !bar) continue;
        if (item.node.matches(".dsl-detail-pin")) {
          const icon = item.node.querySelector("svg");
          if (icon) {
            const box = icon.getBoundingClientRect();
            iconEdits.set(icon, center - (box.top + box.bottom) / 2);
          }
          continue;
        }
        const first = item.metric?.rect ?? item.rect,
          band = anchor.metric.rect;
        if (
          !bar &&
          Math.min(first.bottom, band.bottom) - Math.max(first.top, band.top) <
            Math.min(first.height, band.height) * 0.5
        )
          continue;
        if (!item.metric && (item.rect.width > 76 || item.rect.height > 48)) continue;
        const baseline =
          !bar && item.metric && !item.chip && !anchor.chip && styleOf(row).alignItems.includes("baseline");
        const at = baseline
          ? item.metric!.base
          : item.chip || !item.metric
            ? (item.rect.top + item.rect.bottom) / 2
            : item.metric.ink;
        const line = bands.length > 1 ? bands.find((band) => band.nodes.has(item.node)) : null;
        edits.set(
          item.node,
          (baseline ? anchor.metric.base : line ? (line.top + line.bottom) / 2 : center) - at,
        );
      }
    }
    const allEdits = new Map<HTMLElement | SVGSVGElement, number>([...edits, ...iconEdits]);
    const origins = new Map([...allEdits.keys()].map((node) => [node, styleOf(node).translate]));
    const scales = new Map(
      [...allEdits]
        .filter(([, offset]) => Math.abs(offset) > 0.1)
        .map(([node]) => [
          node,
          node instanceof SVGSVGElement
            ? node.getBoundingClientRect().height / Number.parseFloat(styleOf(node).height) || 1
            : node.offsetHeight
              ? node.getBoundingClientRect().height / node.offsetHeight
              : 1,
        ]),
    );
    for (const [node, offset] of allEdits)
      if (Math.abs(offset) > 0.1) {
        const original = origins.get(node)!,
          [x, y] = original === "none" ? ["0px", "0px"] : original.split(/\s+/);
        offsets.set(node, node.style.translate);
        const scale = scales.get(node)!;
        node.style.translate = `${x} calc(${y ?? "0px"} + ${(offset / (scale || 1)).toFixed(2)}px)`;
      }
    for (const [shell, height] of headerSizes) {
      const value = height + "px";
      if (shell.style.getPropertyValue("--reader-block-header-height") !== value)
        shell.style.setProperty("--reader-block-header-height", value);
    }
    for (const [shell, center] of headerCenters) {
      const value = center.toFixed(2) + "px";
      if (shell.style.getPropertyValue("--reader-block-first-line-center") !== value)
        shell.style.setProperty("--reader-block-first-line-center", value);
    }
    styles.clear();
    clipping.clear();
    metrics.clear();
  };
  if (options.staticRender) {
    for (const owner of staticRoots) {
      if (owner.matches(selector)) visible.add(owner);
      owner.querySelectorAll<HTMLElement>(selector).forEach((node) => visible.add(node));
    }
    align();
    for (const owner of staticRoots) {
      const ownOffsets = [...offsets].filter(([node]) => owner.contains(node)),
        ownPadding = [...padding].filter(([node]) => owner.contains(node));
      staticPreparations.set(owner, () => {
        for (const [node, value] of ownOffsets) node.style.translate = value;
        for (const [node, [top, bottom]] of ownPadding) {
          node.style.paddingTop = top;
          node.style.paddingBottom = bottom;
        }
      });
    }
    return;
  }
  let minimapGesture = false,
    quietUntil = 0,
    settleTimer = 0;
  const schedule = () => {
    if (minimapGesture) return;
    const wait = quietUntil - performance.now();
    if (wait > 0) {
      if (!settleTimer)
        settleTimer = window.setTimeout(() => {
          settleTimer = 0;
          schedule();
        }, wait);
      return;
    }
    if (!frame) frame = requestAnimationFrame(align);
  };
  const invalidate = () => {
    fullAlignment = true;
    aligned = new WeakSet();
    // Offscreen fragments retain inline calibration while their typography
    // can change. Drop that stale first-line anchor immediately; CSS uses the
    // current line box until the fragment receives its measured correction.
    for (const node of observed)
      if (node.matches(".reader-block-toggle.cb-head"))
        (node.parentElement?.parentElement as HTMLElement | null)?.style.removeProperty(
          "--reader-block-first-line-center",
        );
    for (const [node, value] of offsets)
      if (node instanceof SVGSVGElement) {
        node.style.translate = value;
        offsets.delete(node);
      }
    schedule();
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (entry.isIntersecting) {
          if (!visible.has(node) && !aligned.has(node)) pendingRows.add(node);
          visible.add(node);
        } else {
          visible.delete(node);
          pendingRows.delete(node);
        }
      }
      if (pendingRows.size || fullAlignment) schedule();
    },
    { rootMargin: "200px" },
  );
  // Chapter and Context shells remain resident even when their rich headings and body
  // shards are evicted. Observing every chip in every shell makes Blink walk
  // thousands of offscreen descendants on each scroll/commit. Keep optical
  // observers only on shells near the reading window; the index reads a
  // logarithmic number of owner rectangles and never mounts content.
  const ownerSelector = ".section-head,.source-context,.custom-block";
  const collectOwners = () =>
    [...root.querySelectorAll<HTMLElement>(ownerSelector)].filter((node) => {
      const parent = node.parentElement?.closest(ownerSelector);
      return !parent || !root.contains(parent);
    });
  const heads = collectOwners();
  let owners = new Set(heads);
  const headIndex = createViewportIndex(heads);
  const activeHeads = new Set<HTMLElement>();
  const headNodes = new Map<HTMLElement, Set<Element>>();
  const observe = (node: Element) => {
    if (observed.has(node)) return;
    let head = node.closest<HTMLElement>(ownerSelector);
    while (head && !owners.has(head)) head = head.parentElement?.closest<HTMLElement>(ownerSelector) ?? null;
    if (head && root.contains(head)) {
      if (!activeHeads.has(head)) return;
      let nodes = headNodes.get(head);
      if (!nodes) headNodes.set(head, (nodes = new Set()));
      nodes.add(node);
    }
    observed.add(node);
    observer.observe(node);
  };
  const mount = (scope: ParentNode) => {
    if (scope instanceof HTMLElement && scope.matches(selector)) observe(scope);
    for (const node of observed)
      if (!node.isConnected) {
        observer.unobserve(node);
        observed.delete(node);
        visible.delete(node as HTMLElement);
        offsets.delete(node as HTMLElement);
        padding.delete(node as HTMLElement);
      }
    for (const node of offsets.keys()) if (!node.isConnected) offsets.delete(node);
    for (const node of padding.keys()) if (!node.isConnected) padding.delete(node);
    for (const row of scope.querySelectorAll(selector)) observe(row);
  };
  let headFrame = 0;
  const refreshHeads = () => {
    headFrame = 0;
    const next = new Set(
      activeReadingSurface() === "document"
        ? headIndex.range(-innerHeight, innerHeight * 2).map((box) => box.element)
        : [],
    );
    for (const head of activeHeads)
      if (!next.has(head)) {
        for (const node of headNodes.get(head) ?? []) {
          observer.unobserve(node);
          observed.delete(node);
          visible.delete(node as HTMLElement);
          pendingRows.delete(node as HTMLElement);
        }
        headNodes.delete(head);
        activeHeads.delete(head);
      }
    for (const head of next)
      if (!activeHeads.has(head)) {
        activeHeads.add(head);
        mount(head);
      }
  };
  const queueHeads = () => {
    if (heads.length && !headFrame) headFrame = requestAnimationFrame(refreshHeads);
  };
  const invalidateHeads = (folds = false) => {
    headIndex.invalidate(folds);
    queueHeads();
  };
  mount(root);
  for (const panel of document.querySelectorAll<HTMLElement>("#topbar,#pane-left")) mount(panel);
  const lifetime = new AbortController();
  queueHeads();
  addEventListener("scroll", queueHeads, { passive: true, signal: lifetime.signal });
  addEventListener("resize", () => invalidateHeads(), { passive: true, signal: lifetime.signal });
  addEventListener("airi:reader-surface", queueHeads, { signal: lifetime.signal });
  addEventListener(
    "compiler:patch-committed",
    (event) => {
      if (!(event as CustomEvent).detail?.outline) return;
      heads.splice(0, heads.length, ...collectOwners());
      owners = new Set(heads);
      invalidateHeads(true);
    },
    { signal: lifetime.signal },
  );
  for (const type of [
    "airi:section-visibility",
    "airi:context-visibility",
    "airi:dsl-source-visibility-changed",
  ])
    addEventListener(type, () => invalidateHeads(true), { signal: lifetime.signal });
  // Optical padding/translation reads can force a giant page's layout. Keep
  // them outside scrubbing and its 250ms + 160ms camera return animation.
  addEventListener(
    "airi:minimap-gesture",
    (event) => {
      minimapGesture = !!(event as CustomEvent).detail.active;
      cancelAnimationFrame(frame);
      frame = 0;
      clearTimeout(settleTimer);
      settleTimer = 0;
      if (!minimapGesture) {
        quietUntil = performance.now() + 450;
        schedule();
      }
    },
    { signal: lifetime.signal },
  );
  root.addEventListener(
    "airi:content-materialized",
    (event) => mount((event as CustomEvent).detail?.root ?? root),
    { signal: lifetime.signal },
  );
  root.addEventListener(
    "airi:rich-heading-mounted",
    (event) => {
      if (event.target instanceof HTMLElement) mount(event.target);
    },
    { signal: lifetime.signal },
  );
  root.addEventListener(
    "airi:content-evicting",
    (event) => {
      const scope = (event as CustomEvent).detail?.root as Node | undefined;
      if (scope instanceof Element || scope instanceof DocumentFragment)
        for (const node of scope.querySelectorAll<HTMLElement>(selector)) {
          visible.delete(node);
          pendingRows.delete(node);
          observer.unobserve(node);
          observed.delete(node);
        }
      if (scope) {
        for (const node of offsets.keys()) if (scope.contains(node)) offsets.delete(node);
        for (const node of padding.keys()) if (scope.contains(node)) padding.delete(node);
      }
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "airi:reader-layout",
    (event) => {
      if (readerLayoutChangesGeometry(event)) invalidateHeads();
      const detail = (event as CustomEvent).detail,
        reasons: string[] = detail?.reasons ?? [detail?.reason ?? "layout"];
      // Vertical flow changes do not change an existing row's optical offsets.
      // New rows arrive through their own observer. Width/font/DSL/fold changes
      // still invalidate every visible row through this same layout channel.
      const positionOnly = new Set([
        "theme",
        "bounds",
        "map-bounds",
        "overlay",
        "info-preview",
        "info-close",
        "settings",
        "guide-place",
        "guide-close",
        "airi:content-materialized",
        "airi:content-evicted",
        // A rich heading's own rows arrive through airi:rich-heading-mounted.
        "heading-mount",
        "heading-unmount",
        "airi:review-window-materialized",
        "airi:review-window-evicted",
      ]);
      if (
        reasons.some((reason) => !positionOnly.has(reason)) ||
        (reasons.includes("bounds") && root.clientWidth !== alignedWidth)
      )
        invalidate();
    },
    { signal: lifetime.signal },
  );
  addEventListener("airi:outline-window", (event) => mount((event as CustomEvent).detail.root), {
    signal: lifetime.signal,
  });
  document.addEventListener(
    "toggle",
    (event) => {
      // A shard's restored folds arrive with its rows; the observer aligns
      // those rows without re-measuring every visible one.
      if (isMountedFoldToggle(event)) return;
      invalidateHeads(true);
      invalidate();
    },
    { capture: true, signal: lifetime.signal },
  );
  document.fonts.ready.then(invalidate);
  document.fonts.addEventListener("loadingdone", invalidate, { signal: lifetime.signal });
  addEventListener("pagehide", (event) => {
    if (!event.persisted) {
      observer.disconnect();
      lifetime.abort();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(headFrame);
      activeHeads.clear();
      headNodes.clear();
      clearTimeout(settleTimer);
    }
  });
}

/** Native pixels and independent fragments use the same bounded preparation as
 * the live reader, without observers, chrome discovery or event listeners. */
export function prepareReaderTypography(root: HTMLElement): void {
  initReaderTypography(root, { staticRender: true });
}

/** One optical transaction across explicitly isolated layout owners. */
export function prepareReaderTypographyBatch(roots: HTMLElement[]): void {
  if (roots.length) initReaderTypography(roots[0], { staticRender: true, staticRoots: roots });
}
