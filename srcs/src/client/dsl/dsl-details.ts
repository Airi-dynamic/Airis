import { visibleViewportBounds } from "../reading/layout/visible-viewport";
import { readerTouchMedia } from "../reader/reader-layout-media";
import { initFigureTextHover } from "../figures/figure-text-hover";
import { isCvHoverHeld, dismissCvHover, cvHoverHeldSurface } from "../overlay/cv-hover";
import { readerGeometry, notifyReaderLayout } from "../reading/layout/reader-geometry";
import { mapSearchRange } from "../search/results/reveal";
import { DEFAULTS } from "../reader/preferences/defaults";
import { prepareReaderTypography } from "../reader/preferences/reader-typography";
import { detailRows } from "./dsl-detail-content";

const dd = DEFAULTS.dslDetails;

type DetailState = {
  owner: HTMLElement;
  trigger: HTMLElement;
  reason: "hover" | "focus" | "touch" | "search";
  touch: boolean;
};

type Placement = "above" | "below" | "right" | "left";

type PlacementRegion = {
  placement: Placement;
  left: number;
  top: number;
  right: number;
  bottom: number;
};

let detailSequence = 0;

/** Normal disclosures share a surface. An explicit CV pin retains its own
 * controller while the next hover/search disclosure gets a fresh surface. */
export function initDslDetails(contentWrap: HTMLElement): () => void {
  const releaseTextHover = initFigureTextHover(contentWrap);
  const disposers = new Set<() => void>();
  const owners = new WeakMap<HTMLElement, HTMLElement>();
  const mount = () => {
    const dispose = createDslDetails(contentWrap, owners, mount, () => disposers.delete(dispose));
    disposers.add(dispose);
  };
  mount();
  return () => {
    releaseTextHover();
    for (const dispose of disposers) dispose();
  };
}

function createDslDetails(
  contentWrap: HTMLElement,
  owners: WeakMap<HTMLElement, HTMLElement>,
  continueDisclosures: () => void,
  disposed: () => void,
): () => void {
  const selector = "[data-dsl-detail-owner]";
  const actions = "a,button,[tabindex='0']";
  const layer = document.createElement("aside");
  layer.className = "dsl-detail-popover";
  layer.id = ++detailSequence === 1 ? "dsl-detail-popover" : "dsl-detail-popover-" + detailSequence;
  layer.setAttribute("role", "tooltip");
  layer.hidden = true;
  layer.setAttribute("data-search-copy", "");
  layer.setAttribute("data-search-overlay", "");
  document.body.append(layer);
  let state: DetailState | null = null;
  let frame = 0;
  let settleFrames = 0;
  let lastPlacement = "";
  const publishPlacement = () => {
    const signature = [
      layer.style.left,
      layer.style.top,
      layer.style.maxWidth,
      layer.style.maxHeight,
      getComputedStyle(layer).font,
    ].join("|");
    if (signature !== lastPlacement) {
      lastPlacement = signature;
      prepareReaderTypography(layer);
      notifyReaderLayout("dsl-detail");
    }
  };
  let hoverIntentTimer = 0;
  let pendingHoverTrigger: HTMLElement | null = null;
  let leaveTimer = 0;
  const lifetime = new AbortController();
  const restoredFocus = new WeakSet<HTMLElement>();
  const restoreFocus = (trigger: HTMLElement) => {
    if (document.activeElement !== trigger) restoredFocus.add(trigger);
    trigger.focus({ preventScroll: true });
  };
  const options = { signal: lifetime.signal };

  const resizeObserver = new ResizeObserver(() => schedulePlace(4));
  resizeObserver.observe(contentWrap);

  const pin = (trigger: HTMLElement, value: boolean) => {
    trigger.closest(selector)?.removeAttribute("data-dsl-detail-pinned");
    trigger.setAttribute("aria-pressed", String(value));
  };

  const rowsSource = (owner: HTMLElement): HTMLElement | null => {
    /* ByteLayout 的精确字段行会把详情三件套放进末尾的 bl-sources 列，
       而比例条等图元直接把它们放在 owner 下。不要依赖固定 DOM 深度；
       aria-describedby 已经给出了该 owner 唯一对应的描述节点，可由其相邻
       data 节点取得同一份可视详情，同时不会误取嵌套 owner 的内容。 */
    const ids = (owner.getAttribute("aria-describedby") ?? "").trim().split(/\s+/u).filter(Boolean);
    for (const id of ids) {
      const description = document.getElementById(id);
      const data = description?.nextElementSibling;
      if (
        description &&
        owner.contains(description) &&
        data instanceof HTMLElement &&
        data.classList.contains("dsl-detail-data")
      ) {
        return data;
      }
    }
    return owner.querySelector<HTMLElement>(":scope > .dsl-detail-data, :scope > summary > .dsl-detail-data");
  };

  let pendingRows: AbortController | null = null;
  const hide = (suppressHover = false, force = false) => {
    if (isCvHoverHeld(layer)) {
      if (!force) return;
      dismissCvHover(layer);
    }
    pendingRows?.abort();
    pendingRows = null;
    clearTimeout(hoverIntentTimer);
    hoverIntentTimer = 0;
    pendingHoverTrigger = null;
    clearTimeout(leaveTimer);
    leaveTimer = 0;
    cancelAnimationFrame(frame);
    frame = 0;
    if (state) {
      resizeObserver.unobserve(state.owner);
      resizeObserver.unobserve(state.trigger);
      if (owners.get(state.trigger) === layer) {
        owners.delete(state.trigger);
        pin(state.trigger, false);
        state.trigger.setAttribute("aria-expanded", "false");
        state.trigger.removeAttribute("aria-controls");
        if (suppressHover) state.trigger.setAttribute("data-dsl-detail-dismissed", "true");
      }
    }
    const wasVisible = !layer.hidden;
    state = null;
    lastPlacement = "";
    layer.hidden = true;
    layer.replaceChildren();
    document.documentElement.classList.toggle(
      "has-dsl-detail",
      !!document.querySelector(".dsl-detail-popover:not([hidden])"),
    );
    if (wasVisible) notifyReaderLayout("dsl-detail-close");
  };

  const place = () => {
    frame = 0;
    if (isCvHoverHeld(layer)) return;
    if (!state || layer.hidden || !state.owner.isConnected) return hide();
    const host = state.trigger.getBoundingClientRect();
    layer.style.removeProperty("min-width");
    layer.style.removeProperty("max-width");
    layer.style.removeProperty("max-height");
    const naturalTip = layer.getBoundingClientRect();
    if (host.width < 1 || host.height < 1) return hide();
    if (naturalTip.width < 1 || naturalTip.height < 1) return;
    const inset = dd.inset;
    const gap = 9;
    const visible = visibleViewportBounds();
    const safe = {
      left: visible.left + inset,
      top: visible.top + inset,
      right: visible.right - inset,
      bottom: visible.bottom - inset,
    };
    const geometry = readerGeometry();
    safe.right = Math.min(safe.right, geometry.content.right - gap);
    safe.top = Math.max(safe.top, geometry.top + gap);
    for (const pane of document.querySelectorAll<HTMLElement>("#pane-left,#pane-right")) {
      if (pane.classList.contains("collapsed") || pane.inert) continue;
      const box = pane.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      if (pane.id === "pane-left") safe.left = Math.max(safe.left, box.right + gap);
      else safe.right = Math.min(safe.right, box.left - gap);
    }
    for (const header of document.querySelectorAll<HTMLElement>("#topbar,.topbar")) {
      const box = header.getBoundingClientRect();
      if (box.top <= visible.top + inset && box.width > (visible.right - visible.left) / 2)
        safe.top = Math.max(safe.top, box.bottom + gap);
    }
    if (safe.right <= safe.left || safe.bottom <= safe.top) return hide();
    // A detail belongs to a visible entry. Reflow or scrolling can move a
    // focused trigger offscreen without changing its dimensions or focus.
    if (
      host.bottom <= safe.top ||
      host.top >= safe.bottom ||
      host.right <= safe.left ||
      host.left >= safe.right
    )
      return hide();
    if (state.touch) {
      layer.style.minWidth = "0";
      layer.style.maxWidth = Math.floor(safe.right - safe.left) + "px";
      layer.style.maxHeight = Math.floor(Math.min(440, (safe.bottom - safe.top) * 0.55)) + "px";
      const box = layer.getBoundingClientRect();
      layer.style.left = Math.round(safe.left + (safe.right - safe.left - box.width) / 2) + "px";
      layer.style.top = Math.round(safe.bottom - box.height) + "px";
      layer.dataset.placement = "below";
      publishPlacement();
      return;
    }
    const settleAgain = () => {
      if (settleFrames > 0) {
        settleFrames -= 1;
        frame = requestAnimationFrame(place);
      }
    };
    const contextHeader = state.trigger.closest(".ctx-card-summary, .ctx-phase-head");
    const attachment = contextHeader?.getBoundingClientRect() ?? host;
    if (contextHeader) {
      // Context sources belong to a header in the prose column. The nested
      // outline and other cards are separate from that disclosure.
      safe.left = Math.max(safe.left, attachment.left);
      safe.right = Math.min(safe.right, attachment.right);
    }
    const content = contentWrap.getBoundingClientRect();
    const leftRecess = content.left - gap - safe.left;
    const rightRecess = safe.right - (content.right + gap);
    const candidates: PlacementRegion[] = [
      {
        placement: "above",
        left: safe.left,
        top: safe.top,
        right: safe.right,
        bottom: Math.min(safe.bottom, attachment.top - gap),
      },
      {
        placement: "below",
        left: safe.left,
        top: Math.max(safe.top, attachment.bottom + gap),
        right: safe.right,
        bottom: safe.bottom,
      },
    ];
    if (!contextHeader)
      candidates.push(
        {
          placement: "right",
          left: Math.max(safe.left, host.right + gap),
          top: safe.top,
          right: safe.right,
          bottom: safe.bottom,
        },
        {
          placement: "left",
          left: safe.left,
          top: safe.top,
          right: Math.min(safe.right, host.left - gap),
          bottom: safe.bottom,
        },
      );
    const dimensions = (region: PlacementRegion) => ({
      width: Math.max(0, region.right - region.left),
      height: Math.max(0, region.bottom - region.top),
    });
    // Keep details near the inspected object. Outer gutters remain fallbacks,
    // while free space inside the figure can be used without covering nodes.
    if (leftRecess >= dd.minWidth)
      candidates.push({
        placement: "left",
        left: safe.left,
        top: safe.top,
        right: content.left - gap,
        bottom: safe.bottom,
      });
    if (rightRecess >= dd.minWidth)
      candidates.push({
        placement: "right",
        left: content.right + gap,
        top: safe.top,
        right: safe.right,
        bottom: safe.bottom,
      });
    const figure = contextHeader ? null : state.owner.closest(".custom-block, .context-host");
    const heldRect = cvHoverHeldSurface()?.getBoundingClientRect();
    const obstacles = figure
      ? [
          ...figure.querySelectorAll<HTMLElement>(
            "[data-figure-obstacle], .xt-tree-primary, .xt-tree-comment, .xt-tree-structural, .dg-node, .dg-edge-label, " +
              ".sw-step, .sw-note, .sw-state, .sw-mlabel, .tl-main, .tl-t, .own-link-label, .ctx-card-summary, .ctx-phase-head",
          ),
        ]
          .filter((element) => element !== state!.trigger)
          .map((element) => element.getBoundingClientRect())
          .filter((rect) => rect.width && rect.height && rect.bottom > safe.top && rect.top < safe.bottom)
      : [];
    // A retained information surface is above ordinary figure content. Offer
    // regions around it so a new disclosure does not disappear underneath it.
    if (heldRect?.width && heldRect.height) {
      candidates.push(
        { placement: "above", ...safe, bottom: Math.min(safe.bottom, heldRect.top - gap) },
        { placement: "below", ...safe, top: Math.max(safe.top, heldRect.bottom + gap) },
      );
      if (!contextHeader)
        candidates.push(
          { placement: "left", ...safe, right: Math.min(safe.right, heldRect.left - gap) },
          { placement: "right", ...safe, left: Math.max(safe.left, heldRect.right + gap) },
        );
    }
    // Nearby rows can extend beyond the owner. Offer the nearest obstacle
    // boundaries instead of jumping directly to a far page gutter.
    const vertical = obstacles.filter(
      (r) => r.top < host.bottom + naturalTip.height / 2 && r.bottom > host.top - naturalTip.height / 2,
    );
    const horizontal = obstacles.filter(
      (r) => r.left < host.right + naturalTip.width / 2 && r.right > host.left - naturalTip.width / 2,
    );
    if (vertical.length) {
      candidates.push({
        placement: "right",
        left: Math.max(host.right, ...vertical.map((r) => r.right)) + gap,
        top: safe.top,
        right: safe.right,
        bottom: safe.bottom,
      });
      candidates.push({
        placement: "left",
        left: safe.left,
        top: safe.top,
        right: Math.min(host.left, ...vertical.map((r) => r.left)) - gap,
        bottom: safe.bottom,
      });
    }
    if (horizontal.length) {
      candidates.push({
        placement: "above",
        left: safe.left,
        top: safe.top,
        right: safe.right,
        bottom: Math.min(host.top, ...horizontal.map((r) => r.top)) - gap,
      });
      candidates.push({
        placement: "below",
        left: safe.left,
        top: Math.max(host.bottom, ...horizontal.map((r) => r.bottom)) + gap,
        right: safe.right,
        bottom: safe.bottom,
      });
    }
    const candidateBox = (region: PlacementRegion) => {
      const size = dimensions(region);
      const width = Math.min(naturalTip.width, size.width),
        height = Math.min(naturalTip.height, size.height);
      const clamp = (value: number, min: number, max: number) =>
        Math.max(min, Math.min(Math.max(min, max), value));
      let left = clamp(host.left + (host.width - width) / 2, region.left, region.right - width);
      let top = clamp(host.top + (host.height - height) / 2, region.top, region.bottom - height);
      if (region.placement === "above") top = region.bottom - height;
      else if (region.placement === "below") top = region.top;
      else if (region.placement === "right") left = region.left;
      else left = region.right - width;
      return { left, top, right: left + width, bottom: top + height, width, height };
    };
    const score = (region: PlacementRegion, index: number) => {
      const size = dimensions(region);
      if (size.width < dd.minRegion || size.height < dd.minRegion) return Number.NEGATIVE_INFINITY;
      const fits = naturalTip.width <= size.width && naturalTip.height <= size.height;
      const retained =
        Math.min(1, size.width / naturalTip.width) * Math.min(1, size.height / naturalTip.height);
      /* 泳道在窄屏没有外侧停靠区时，宁可使用事件左右剩余空间，也不优先
         遮住紧邻的上一/下一事件；其他 DSL 延续阅读方向上的上、下优先。 */
      const preference = state!.owner.closest(".swimlane")
        ? ([1, 1, 4, 3][index] ?? 0)
        : ([4, 3, 2, 1][index] ?? 0);
      const box = candidateBox(region);
      const covered =
        heldRect &&
        box.left < heldRect.right &&
        box.right > heldRect.left &&
        box.top < heldRect.bottom &&
        box.bottom > heldRect.top;
      const overlap = obstacles.reduce(
        (sum, obstacle) =>
          sum +
          Math.max(0, Math.min(box.right, obstacle.right + 4) - Math.max(box.left, obstacle.left - 4)) *
            Math.max(0, Math.min(box.bottom, obstacle.bottom + 4) - Math.max(box.top, obstacle.top - 4)),
        0,
      );
      const distance = Math.hypot(
        box.left + box.width / 2 - host.left - host.width / 2,
        box.top + box.height / 2 - host.top - host.height / 2,
      );
      return (
        (covered ? -100_000_000 : 0) +
        (overlap === 0 ? 4_000_000 : -Math.min(overlap, 250_000) * 20) +
        (fits ? 2_000_000 : 0) +
        retained * 1_000_000 +
        preference * 1000 +
        Math.min(size.width * size.height, 250_000) / 1000 -
        distance * 50
      );
    };
    const scores = candidates.map(score);
    let bestIndex = scores.findIndex(Number.isFinite);
    if (bestIndex < 0) {
      // 极端窄小视口可能让四个方向都达不到常规可读下限。此时仍选择
      // 面积最大的非遮挡区域，而不是退回默认的上方并压成 1px 高浮层。
      bestIndex = candidates.reduce((best, candidate, index) => {
        const size = dimensions(candidate);
        const bestSize = dimensions(candidates[best]);
        return size.width * size.height > bestSize.width * bestSize.height ? index : best;
      }, 0);
    } else {
      for (let index = bestIndex + 1; index < candidates.length; index += 1) {
        if (scores[index] > scores[bestIndex]) bestIndex = index;
      }
    }
    const best = candidates[bestIndex];
    const region = dimensions(best);
    layer.style.minWidth = `${Math.max(1, Math.min(dd.minWidth, Math.floor(region.width)))}px`;
    layer.style.maxWidth = `${Math.max(1, Math.floor(region.width))}px`;
    layer.style.maxHeight = `${Math.max(1, Math.floor(region.height))}px`;
    const tip = layer.getBoundingClientRect();
    const clamp = (value: number, min: number, max: number) =>
      Math.max(min, Math.min(Math.max(min, max), value));
    let left = clamp(host.left + (host.width - tip.width) / 2, best.left, best.right - tip.width);
    let top = clamp(host.top + (host.height - tip.height) / 2, best.top, best.bottom - tip.height);
    if (best.placement === "above") top = best.bottom - tip.height;
    else if (best.placement === "below") top = best.top;
    else if (best.placement === "right") left = best.left;
    else left = best.right - tip.width;
    layer.dataset.placement = best.placement;
    layer.style.left = `${Math.round(left)}px`;
    layer.style.top = `${Math.round(top)}px`;
    publishPlacement();
    settleAgain();
  };

  function schedulePlace(settle = 0) {
    if (!state || layer.hidden) return;
    settleFrames = Math.max(settleFrames, settle);
    if (!frame) frame = requestAnimationFrame(place);
  }
  const hoverSurface = (trigger: HTMLElement) =>
    trigger.closest<HTMLElement>(
      ".context-host summary.ctx-card-summary,.context-host summary.ctx-phase-head",
    ) ?? trigger;
  const belongs = (node: Node | null) =>
    !!node && !!state && (hoverSurface(state.trigger).contains(node) || layer.contains(node));
  const cancelLeave = () => {
    clearTimeout(leaveTimer);
    leaveTimer = 0;
  };
  const held = () => isCvHoverHeld(layer) || state?.reason === "touch" || state?.reason === "search";
  const leave = () => {
    cancelLeave();
    if (!state || held()) return;
    leaveTimer = window.setTimeout(() => {
      if (
        !held() &&
        !(state && hoverSurface(state.trigger).matches(":hover")) &&
        !layer.matches(":hover") &&
        !belongs(document.activeElement)
      )
        hide();
    }, 260);
  };
  const show = (trigger: HTMLElement, reason: DetailState["reason"] = "hover") => {
    if (isCvHoverHeld(layer)) return;
    const touch = reason === "touch",
      persistent = touch || reason === "search";
    clearTimeout(hoverIntentTimer);
    cancelLeave();
    pendingHoverTrigger = null;
    if (trigger.getAttribute("data-dsl-detail-dismissed") === "true" && !persistent) return;
    const owner = trigger.closest<HTMLElement>(selector);
    if (!owner || !contentWrap.contains(owner)) return;
    const source = rowsSource(owner);
    if (!source) return;
    hide();
    const request = new AbortController();
    const rows = detailRows(source, request.signal);
    if (typeof rows === "string") {
      present(trigger, owner, reason, rows);
    } else {
      pendingRows = request;
      present(trigger, owner, reason, '<p class="reader-notice" role="status">正在载入详情…</p>');
      void rows.then(
        (html) => {
          if (request.signal.aborted || pendingRows !== request || !source.isConnected) return;
          pendingRows = null;
          if (state?.trigger === trigger) present(trigger, owner, state.reason, html);
        },
        () => {
          if (request.signal.aborted || pendingRows !== request) return;
          pendingRows = null;
          if (state?.trigger === trigger)
            present(
              trigger,
              owner,
              state.reason,
              '<p class="reader-notice" role="status">详情未能载入，请关闭后重试。</p>',
            );
        },
      );
    }
  };
  const present = (trigger: HTMLElement, owner: HTMLElement, reason: DetailState["reason"], html: string) => {
    if (!html.trim()) return;
    const touch = reason === "touch",
      persistent = touch || reason === "search";
    if (state?.trigger !== trigger) {
      resizeObserver.observe(owner);
      resizeObserver.observe(trigger);
    }
    layer.innerHTML = '<div class="dsl-detail-content">' + html + "</div>";
    for (const element of layer.querySelectorAll("[id],[data-search-owner]")) {
      element.removeAttribute("id");
      element.removeAttribute("data-search-owner");
    }
    state = { owner, trigger, reason, touch };
    owners.set(trigger, layer);
    pin(trigger, touch);
    trigger.setAttribute("aria-controls", layer.id);
    trigger.setAttribute("aria-expanded", "true");
    layer.setAttribute("role", persistent || layer.querySelector(actions) ? "dialog" : "tooltip");
    layer.setAttribute("aria-label", trigger.getAttribute("aria-label")?.replace(/^查看/u, "") ?? "详情");
    layer.dataset.touch = String(touch);
    layer.dataset.reason = reason;
    layer.hidden = false;
    document.documentElement.classList.add("has-dsl-detail");
    schedulePlace(4);
  };
  contentWrap.addEventListener(
    "airi:search-reveal",
    (event) => {
      if (isCvHoverHeld(layer)) return;
      const detail = (event as CustomEvent<{ range: Range; visibleRange: Range; error?: Error }>).detail;
      const data = detail.range.startContainer.parentElement?.closest<HTMLElement>(".dsl-detail-data");
      const owner = data?.closest<HTMLElement>(selector);
      const trigger =
        owner &&
        [owner, ...owner.querySelectorAll<HTMLElement>("[data-dsl-detail-trigger]")].find(
          (button) => button.matches("[data-dsl-detail-trigger]") && button.closest(selector) === owner,
        );
      if (!data || !trigger || !data.contains(detail.range.endContainer)) return;
      trigger.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      show(trigger, "search");
      const copy = layer.querySelector(".dsl-detail-content");
      const visible = copy && mapSearchRange(detail.range, data, copy);
      if (!visible) {
        detail.error = Error("详情文本已变化，请重新搜索");
        return;
      }
      place();
      detail.visibleRange = visible;
    },
    options,
  );
  const triggerFrom = (target: EventTarget | null) =>
    target instanceof Element
      ? target.closest<HTMLElement>("[data-dsl-detail-trigger],.dsl-detail-pin")
      : null;
  const hoverTriggerFrom = (target: EventTarget | null) => {
    const direct = triggerFrom(target);
    if (direct || !(target instanceof Element)) return direct;
    // Context summaries are the visible reading target; their info button
    // remains the keyboard/touch entry and clicking the title still folds it.
    return (
      target
        .closest(".context-host summary.ctx-card-summary,.context-host summary.ctx-phase-head")
        ?.querySelector<HTMLElement>(":scope > [data-dsl-detail-trigger],:scope > .dsl-detail-pin") ?? null
    );
  };
  contentWrap.addEventListener(
    "pointerover",
    (event) => {
      if (event.pointerType === "touch") return;
      const trigger = hoverTriggerFrom(event.target);
      if (!trigger || held()) return;
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (related && hoverSurface(trigger).contains(related)) return;
      cancelLeave();
      trigger.removeAttribute("data-dsl-detail-dismissed");
      clearTimeout(hoverIntentTimer);
      pendingHoverTrigger = trigger;
      hoverIntentTimer = window.setTimeout(() => {
        if (pendingHoverTrigger === trigger && hoverSurface(trigger).matches(":hover")) show(trigger);
        pendingHoverTrigger = null;
      }, 250);
    },
    options,
  );
  contentWrap.addEventListener(
    "pointerout",
    (event) => {
      const trigger = hoverTriggerFrom(event.target);
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (!trigger || (related && hoverSurface(trigger).contains(related))) return;
      if (pendingHoverTrigger === trigger) {
        clearTimeout(hoverIntentTimer);
        pendingHoverTrigger = null;
      }
      if (!belongs(related)) leave();
    },
    options,
  );
  contentWrap.addEventListener(
    "focusin",
    (event) => {
      const trigger = triggerFrom(event.target);
      if (trigger && !held()) {
        if (restoredFocus.delete(trigger)) return;
        trigger.removeAttribute("data-dsl-detail-dismissed");
        show(trigger, "focus");
      }
    },
    options,
  );
  contentWrap.addEventListener(
    "focusout",
    (event) => {
      if (!belongs(event.relatedTarget instanceof Node ? event.relatedTarget : null)) leave();
    },
    options,
  );
  contentWrap.addEventListener(
    "click",
    (event) => {
      const trigger = triggerFrom(event.target);
      if (!trigger) return;
      event.preventDefault();
      event.stopPropagation();
      const touch =
        (event as PointerEvent).pointerType === "touch" ||
        (!(event as PointerEvent).pointerType &&
          event.detail > 0 &&
          readerTouchMedia().matches &&
          matchMedia("(hover:none)").matches);
      if (touch && state?.trigger === trigger && state.reason === "touch") hide(true);
      else {
        // Escape suppresses incidental hover/focus until the pointer leaves.
        // An explicit click (including keyboard activation) is a new request.
        trigger.removeAttribute("data-dsl-detail-dismissed");
        show(trigger, touch ? "touch" : "focus");
      }
    },
    options,
  );
  addEventListener(
    "airi:cv-hover-change",
    (event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.surface === layer) continueDisclosures();
      else if (detail?.previous === layer) dispose();
    },
    options,
  );
  layer.addEventListener(
    "airi:capture-citation-return",
    (event) => {
      if (state) (event as CustomEvent<{ returnFocus: HTMLElement }>).detail.returnFocus = state.trigger;
    },
    options,
  );
  layer.addEventListener("pointerenter", cancelLeave, options);
  layer.addEventListener("pointerleave", leave, options);
  layer.addEventListener("focusin", cancelLeave, options);
  layer.addEventListener(
    "focusout",
    (event) => {
      if (!belongs(event.relatedTarget instanceof Node ? event.relatedTarget : null)) leave();
    },
    options,
  );
  layer.addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented || event.key !== "Tab" || !state) return;
      const links = layer.querySelectorAll<HTMLElement>(actions);
      const boundary = event.shiftKey ? links[0] : links[links.length - 1];
      if (document.activeElement !== boundary) return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = state.trigger;
      hide(true, true);
      restoreFocus(trigger);
    },
    options,
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (state && !belongs(event.target instanceof Node ? event.target : null)) hide(true);
    },
    { capture: true, signal: lifetime.signal },
  );
  // The portal owns entry from its trigger before a graph can schedule its
  // member-navigation Tab. A deferred graph move would replace this detail.
  contentWrap.addEventListener(
    "keydown",
    (event) => {
      if (
        event.defaultPrevented ||
        event.key !== "Tab" ||
        event.shiftKey ||
        state?.trigger !== document.activeElement
      )
        return;
      const link = layer.querySelector<HTMLElement>(actions);
      if (!link) return;
      event.preventDefault();
      event.stopPropagation();
      link.focus();
    },
    { capture: true, signal: lifetime.signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      const surface = triggerFrom(event.target);
      if (
        (event.key === "Enter" || event.key === " ") &&
        surface &&
        !(surface instanceof HTMLButtonElement)
      ) {
        event.preventDefault();
        if (!event.repeat) surface.click();
        return;
      }
      if (event.key !== "Escape" || !state) return;
      const trigger = state.trigger,
        active = document.activeElement,
        selection = getSelection(),
        selectedDetail =
          selection &&
          !selection.isCollapsed &&
          layer.contains(selection.anchorNode) &&
          layer.contains(selection.focusNode);
      // Dragging over ordinary detail text blurs the trigger to BODY. Keep
      // that reading interaction attached to its object without taking focus
      // back from an external control that the reader has since entered.
      const restore =
        layer.contains(active) ||
        (selectedDetail && (active === document.body || active === document.documentElement));
      hide(true, true);
      event.preventDefault();
      event.stopPropagation();
      if (restore) restoreFocus(trigger);
    },
    options,
  );
  addEventListener(
    "airi:search-clear",
    () => {
      if (state?.reason === "search") hide();
    },
    options,
  );
  addEventListener(
    "airi:reader-surface",
    (event) => {
      if ((event as CustomEvent).detail.main !== "source" || !state) return;
      restoredFocus.add(state.trigger);
      hide(true, true);
    },
    options,
  );
  addEventListener("airi:reader-layout", () => schedulePlace(1), options);
  addEventListener("resize", () => schedulePlace(4), { passive: true, signal: lifetime.signal });
  addEventListener("scroll", () => schedulePlace(2), {
    passive: true,
    capture: true,
    signal: lifetime.signal,
  });
  document.addEventListener("toggle", () => schedulePlace(4), { capture: true, signal: lifetime.signal });
  document.addEventListener("airi:content-change", () => schedulePlace(2), options);
  window.visualViewport?.addEventListener("resize", () => schedulePlace(4), options);
  window.visualViewport?.addEventListener("scroll", () => schedulePlace(2), options);
  const fontsChanged = () => {
    lastPlacement = "";
    schedulePlace(4);
  };
  document.fonts?.ready.then(fontsChanged);
  document.fonts?.addEventListener("loadingdone", fontsChanged, options);
  let finished = false;
  const dispose = () => {
    if (finished) return;
    finished = true;
    hide(false, true);
    lifetime.abort();
    resizeObserver.disconnect();
    layer.remove();
    disposed();
  };
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) dispose();
    },
    { signal: lifetime.signal },
  );
  return dispose;
}
