import { isCvHoverHeld, dismissCvHover } from "../overlay/cv-hover";
import {
  notifyReaderLayout,
  readerContentViewport,
  readerLayoutChangesGeometry,
} from "../reading/layout/reader-geometry";
import { intersectViewport, visibleViewportBounds } from "../reading/layout/visible-viewport";
import { readerPreview, readerPreviewOwner } from "./reader-preview";
import { suppressNativeControlTitles } from "../figures/layout/native-control-descriptions";
import { warmReaderPanelFonts } from "./preferences/reader-panel-fonts";
import { copyReaderText } from "../clipboard";
import {
  hasOutlinePreviewFields,
  prepareOutlineDetail,
  syncOutlineDetails,
} from "./outline/reader-outline-details";

/** Shared reader controls use delegation: no listeners or observers per section. */
export function initReaderPresentation(): void {
  const settings = document.getElementById("reader-settings");
  settings?.setAttribute("popover", "manual");
  // Browser-resource updates may retain an already published shell. Give that
  // shell the same header/body boundary as the current server-side template.
  if (settings && !settings.querySelector(":scope > .reader-settings-body")) {
    const body = document.createElement("div");
    body.className = "reader-settings-body";
    body.dataset.nativeScroll = "";
    for (const child of [...settings.children])
      if (!child.classList.contains("reader-settings-header")) body.append(child);
    settings.append(body);
  }
  const settingsBody = settings?.querySelector<HTMLElement>(":scope > .reader-settings-body");
  const launcher = document.getElementById("btn-display");
  settings?.querySelector("#btn-reader-density")?.closest(".reader-settings-card")?.remove();
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  if (settings && document.documentElement.dataset.nativeMinimap === "4") warmReaderPanelFonts(settings);
  suppressNativeControlTitles(document, signal);
  initSectionMetadata(signal);
  const preview = document.createElement("aside");
  preview.className = "reader-info-preview";
  preview.hidden = true;
  preview.setAttribute("popover", "manual");
  preview.setAttribute("aria-label", "章节信息预览");
  document.body.append(preview);
  let timer = 0;
  let owner: HTMLElement | null = null;
  let focusReturn: HTMLElement | null = null;
  let restoringFocus = false;
  let pending: "open" | "close" | null = null;
  let previewRequest = 0;
  let loadingOwner: HTMLElement | null = null;
  let preparation: AbortController | null = null;
  signal.addEventListener("abort", () => preparation?.abort(), { once: true });
  function previewOwnerAvailable(button: HTMLElement): boolean {
    // Explorer info buttons are deliberately hidden; their visible row owns
    // the disclosure. Search/bookmark buttons are their own visible owner.
    const row = button.closest<HTMLElement>(".nav-item,.reader-tree-row,[data-reader-preview]") ?? button;
    if (!row.isConnected || row.closest("[hidden],[inert],.pane.collapsed")) return false;
    const css = getComputedStyle(row);
    if (css.display === "none" || css.visibility === "hidden") return false;
    const rect = row.getBoundingClientRect();
    const scroller = row.closest<HTMLElement>(
      ".page-search-results,.gs-results,[data-reader-outline],.reader-explorer,#bookmark-list",
    );
    const bounds = scroller?.getBoundingClientRect();
    const screen = visibleViewportBounds();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.right > Math.max(screen.left, bounds?.left ?? screen.left) &&
      rect.left < Math.min(screen.right, bounds?.right ?? screen.right) &&
      rect.bottom > Math.max(screen.top, bounds?.top ?? screen.top) &&
      rect.top < Math.min(screen.bottom, bounds?.bottom ?? screen.bottom)
    );
  }
  const cancelTimer = () => {
    clearTimeout(timer);
    timer = 0;
    pending = null;
  };
  const hidePreview = (returnFocus = false, force = false) => {
    if (isCvHoverHeld(preview)) {
      if (!force) return;
      dismissCvHover(preview);
    }
    const pane = owner?.closest<HTMLElement>("#pane-left,#pane-right");
    const target =
      returnFocus && preview.contains(document.activeElement)
        ? focusReturn && previewOwnerAvailable(focusReturn)
          ? focusReturn
          : document.getElementById(pane?.id === "pane-right" ? "btn-right" : "btn-left")
        : null;
    previewRequest++;
    preparation?.abort();
    preparation = null;
    loadingOwner = null;
    cancelTimer();
    owner = null;
    if (!preview.hidden) {
      if (preview.matches(":popover-open")) preview.hidePopover();
      preview.hidden = true;
      notifyReaderLayout("info-close");
    }
    if (target) {
      restoringFocus = true;
      target.focus({ preventScroll: true });
      restoringFocus = false;
    }
  };
  const settingsHost = launcher?.closest<HTMLElement>(".tb-display");
  let settingsPinned = false,
    settingsDragging = false,
    settingsComposing = false;
  let settingsCloseTimer = 0;
  let settingsFrame = 0;
  const placeSettings = () => {
    settingsFrame = 0;
    if (!settings || settings.hidden) return;
    const screen = visibleViewportBounds();
    const bar = launcher?.closest(".topbar")?.getBoundingClientRect();
    const inset = 12;
    const width = Math.max(0, Math.min(396, screen.right - screen.left - 2 * inset));
    const top = Math.max(screen.top, bar?.bottom ?? screen.top) + 8;
    settings.style.setProperty("--reader-settings-left", `${screen.right - width - inset}px`);
    settings.style.setProperty("--reader-settings-top", `${top}px`);
    settings.style.setProperty("--reader-settings-width", `${width}px`);
    settings.style.setProperty("--reader-settings-height", `${Math.max(0, screen.bottom - top - inset)}px`);
    const focused = document.activeElement;
    if (focused && settingsBody?.clientHeight && settingsBody.contains(focused)) {
      const viewport = settingsBody.getBoundingClientRect();
      const label = focused.closest(".display-range-setting")?.getBoundingClientRect();
      const field = label && label.height <= viewport.height ? label : focused.getBoundingClientRect();
      const fieldBottom = Math.min(field.bottom, field.top + viewport.height);
      // Scroll the settings body so a clipped field does not move the article or the visual viewport.
      const delta = Math.min(0, field.top - viewport.top) || Math.max(0, fieldBottom - viewport.bottom);
      if (delta) settingsBody.scrollTop += delta;
    }
  };
  const scheduleSettings = () => {
    if (settings && !settings.hidden && !settingsFrame) settingsFrame = requestAnimationFrame(placeSettings);
  };
  const setSettings = (open: boolean, focus = false) => {
    clearTimeout(settingsCloseTimer);
    if (!settings) return;
    if (!open) settingsPinned = false;
    const changed = settings.hidden === open;
    if (changed && open) hidePreview();
    if (changed && !open) settings.hidePopover();
    settings.hidden = !open;
    settings.inert = !open;
    if (changed && open) settings.showPopover();
    if (changed && open) placeSettings();
    launcher?.setAttribute("aria-expanded", String(open));
    launcher?.setAttribute("aria-pressed", String(open && settingsPinned));
    if (changed) notifyReaderLayout("settings");
    if (focus) launcher?.focus({ preventScroll: true });
  };
  const queueSettingsClose = () => {
    clearTimeout(settingsCloseTimer);
    settingsCloseTimer = window.setTimeout(() => {
      if (
        settingsPinned ||
        settingsDragging ||
        settingsComposing ||
        settingsHost?.matches(":hover") ||
        settingsHost?.contains(document.activeElement)
      )
        return;
      setSettings(false);
    }, 180);
  };
  settingsHost?.addEventListener(
    "pointerenter",
    (event) => {
      if (event.pointerType === "mouse" && !event.buttons) setSettings(true);
    },
    { signal },
  );
  settingsHost?.addEventListener("pointerleave", queueSettingsClose, { signal });
  // Passing the launcher with Tab must not insert the entire settings form
  // into keyboard navigation. Enter and Space activate its normal click.
  settingsHost?.addEventListener("focusout", queueSettingsClose, { signal });
  settings?.addEventListener(
    "pointerdown",
    () => {
      settingsDragging = true;
      clearTimeout(settingsCloseTimer);
    },
    { signal },
  );
  for (const type of ["pointerup", "pointercancel"])
    addEventListener(
      type,
      () => {
        settingsDragging = false;
        queueSettingsClose();
      },
      { signal },
    );
  settings?.addEventListener(
    "compositionstart",
    () => {
      settingsComposing = true;
    },
    { signal },
  );
  settings?.addEventListener(
    "compositionend",
    () => {
      settingsComposing = false;
      queueSettingsClose();
    },
    { signal },
  );
  setSettings(false);
  // Figure guides share the reader's floating layer. A virtualized figure's
  // paint containment must not clip the lower half of an open guide.
  const guides = new Set<HTMLDetailsElement>();
  const prepareGuide = (guide: HTMLDetailsElement, panel: HTMLElement) => {
    panel.classList.add("reader-help-panel");
    if (panel.querySelector(":scope > .hp-title")) return;
    const header = document.createElement("div");
    header.className = "hp-title";
    const title = document.createElement("span");
    title.setAttribute("role", "heading");
    title.setAttribute("aria-level", "2");
    title.textContent = "符号说明";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "cb-guide-close";
    close.dataset.readerGuideClose = "";
    close.setAttribute("aria-label", "关闭符号说明");
    close.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8"/></svg>';
    header.append(title, close);
    panel.prepend(header);
    panel.setAttribute("data-native-scroll", "");
    // Older compiled guides included decorative wave characters in the label.
    // Keep one readable label; the shared guide stylesheet draws its SVG mark.
    for (const wave of panel.querySelectorAll<HTMLElement>(".lg-sample .xt-wave"))
      wave.textContent = wave.textContent!.replace(/^～+|～+$/gu, "");
    panel.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed" && guide.open) guide.open = false;
      },
      { signal },
    );
  };
  let guideFrame = 0;
  const placeGuides = () => {
    guideFrame = 0;
    let changed = false;
    for (const guide of guides) {
      if (!guide.isConnected || !guide.open) {
        guides.delete(guide);
        continue;
      }
      const summary = guide.querySelector<HTMLElement>(":scope > summary"),
        panel = guide.querySelector<HTMLElement>(":scope > .cb-guide-panel");
      if (!summary || !panel || isCvHoverHeld(panel)) continue;
      const rect = summary.getBoundingClientRect(),
        bounds = intersectViewport(readerContentViewport()),
        top = bounds.top + 12;
      if (
        bounds.right - bounds.left <= 24 ||
        rect.bottom < top ||
        rect.top > bounds.bottom ||
        rect.right <= bounds.left ||
        rect.left >= bounds.right
      ) {
        guide.open = false;
        continue;
      }
      const below = bounds.bottom - rect.bottom - 6,
        above = rect.top - top - 6;
      const down = below >= above,
        room = Math.max(1, down ? below : above);
      const previous = panel.style.cssText;
      prepareGuide(guide, panel);
      panel.dataset.readerGuideFloating = "";
      panel.popover = "auto";
      if (typeof panel.showPopover === "function" && !panel.matches(":popover-open")) panel.showPopover();
      Object.assign(panel.style, {
        position: "fixed",
        right: "auto",
        width: `min(var(--reader-help-panel-width), ${bounds.right - bounds.left - 24}px)`,
        maxHeight: Math.min((bounds.bottom - bounds.top) * 0.7, room) + "px",
      });
      const size = panel.getBoundingClientRect();
      panel.style.left =
        Math.max(bounds.left + 12, Math.min(bounds.right - size.width - 12, rect.right - size.width)) + "px";
      panel.style.top = (down ? rect.bottom + 6 : Math.max(top, rect.top - size.height - 6)) + "px";
      changed ||= previous !== panel.style.cssText;
    }
    if (changed) notifyReaderLayout("guide-place");
  };
  const scheduleGuides = () => {
    if (guides.size && !guideFrame) guideFrame = requestAnimationFrame(placeGuides);
  };
  let hoverPending: HTMLDetailsElement | null = null;
  let hoverOpen: HTMLDetailsElement | null = null;
  let hoverDelay = 0;
  let hoverExit = 0;
  const clearGuideDelay = () => {
    clearTimeout(hoverDelay);
    hoverPending = null;
  };
  const guidePart = (target: EventTarget | null) =>
    target instanceof Element
      ? target.closest<HTMLElement>(".reader-block-guide > :is(summary, .cb-guide-panel)")
      : null;
  document.addEventListener(
    "pointerover",
    (event) => {
      const part = guidePart(event.target);
      if (event.pointerType !== "mouse" || event.buttons || !part || guidePart(event.relatedTarget) === part)
        return;
      const guide = part.parentElement as HTMLDetailsElement;
      if (guide === hoverOpen) clearTimeout(hoverExit);
      if (!part.matches("summary") || guide.open) return;
      clearGuideDelay();
      hoverPending = guide;
      hoverDelay = window.setTimeout(() => {
        hoverPending = null;
        if (!part.isConnected || !part.matches(":hover") || guide.open || document.hidden) return;
        hoverOpen = guide;
        guide.open = true;
      }, 2000);
    },
    { signal },
  );
  document.addEventListener(
    "pointerout",
    (event) => {
      if (event.pointerType !== "mouse") return;
      const guide = guidePart(event.target)?.parentElement;
      if (!guide || guidePart(event.relatedTarget)?.parentElement === guide) return;
      if (hoverPending === guide) clearGuideDelay();
      const open = hoverOpen;
      if (open && open === guide) {
        clearTimeout(hoverExit);
        hoverExit = window.setTimeout(() => {
          const panel = open.querySelector<HTMLElement>(":scope > .cb-guide-panel");
          if (!panel || !isCvHoverHeld(panel)) open.open = false;
        }, 160);
      }
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") clearGuideDelay();
    },
    { capture: true, signal },
  );
  document.addEventListener(
    "click",
    (event) => {
      const close =
        event.target instanceof Element ? event.target.closest("[data-reader-guide-close]") : null;
      const guide = close?.closest<HTMLDetailsElement>(".reader-block-guide");
      if (!guide) return;
      event.preventDefault();
      event.stopPropagation();
      guide.open = false;
      guide.querySelector<HTMLElement>(":scope > summary")?.focus({ preventScroll: true });
    },
    { signal },
  );
  document.addEventListener(
    "toggle",
    (event) => {
      const guide = event.target;
      if (!(guide instanceof HTMLDetailsElement) || !guide.matches(".reader-block-guide")) return;
      if (guide.open) {
        guides.add(guide);
        scheduleGuides();
      } else {
        if (hoverOpen === guide) hoverOpen = null;
        guides.delete(guide);
        const panel = guide.querySelector<HTMLElement>(":scope > .cb-guide-panel");
        if (panel) {
          dismissCvHover(panel);
          if (panel.matches(":popover-open")) panel.hidePopover();
          delete panel.dataset.readerGuideFloating;
          for (const name of ["position", "left", "right", "top", "width", "max-height"])
            panel.style.removeProperty(name);
        }
        notifyReaderLayout("guide-close");
      }
    },
    { capture: true, signal },
  );
  addEventListener(
    "scroll",
    (event) => {
      if (
        ![...guides].some((guide) => guide.querySelector(".cb-guide-panel")?.contains(event.target as Node))
      )
        scheduleGuides();
    },
    { capture: true, passive: true, signal },
  );
  addEventListener("resize", scheduleGuides, { passive: true, signal });
  addEventListener("resize", scheduleSettings, { passive: true, signal });
  settingsBody?.querySelector("#ui-font-scale")?.addEventListener("input", scheduleSettings, { signal });
  for (const type of ["resize", "scroll"])
    window.visualViewport?.addEventListener(
      type,
      () => {
        scheduleGuides();
        scheduleSettings();
      },
      { passive: true, signal },
    );
  addEventListener(
    "airi:reader-layout",
    (event) => {
      const detail = (event as CustomEvent).detail;
      const causes: string[] = detail?.reasons ?? [detail?.reason ?? detail ?? "layout"];
      if (causes.some((reason) => typeof reason !== "string" || !reason.startsWith("guide-")))
        scheduleGuides();
    },
    { signal },
  );
  document.fonts.addEventListener("loadingdone", scheduleGuides, { signal });
  addEventListener(
    "pagehide",
    (event) => {
      clearGuideDelay();
      clearTimeout(hoverExit);
      if (hoverOpen) hoverOpen.open = false;
      if (!event.persisted) {
        cancelAnimationFrame(guideFrame);
        guides.clear();
      }
    },
    { signal },
  );

  const syncAll = (root: ParentNode = document) => {
    root.querySelectorAll<HTMLElement>(".nav-item").forEach((row) => {
      syncOutlineDetails(row);
    });
  };
  addEventListener(
    "airi:outline-window",
    (event) => {
      if (owner && !owner.isConnected) hidePreview();
      syncAll((event as CustomEvent).detail.root);
    },
    { signal },
  );
  syncAll();
  launcher?.addEventListener(
    "click",
    () => {
      settingsPinned = !settingsPinned;
      setSettings(settingsPinned);
    },
    { signal },
  );
  settings
    ?.querySelector("[data-reader-settings-close]")
    ?.addEventListener("click", () => setSettings(false, true), { signal });
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const copy = target.closest<HTMLButtonElement>("[data-reader-copy-symbol]");
      if (copy) {
        const symbol = copy.dataset.readerCopySymbol!;
        copyReaderText(symbol)
          .then(() => {
            if (!copy.isConnected) return;
            copy.textContent = "已复制";
            setTimeout(() => {
              if (copy.isConnected) copy.textContent = "复制符号";
            }, 1200);
          })
          .catch(() => {
            const code = copy.parentElement?.querySelector("code");
            if (code) {
              const range = document.createRange();
              range.selectNodeContents(code);
              getSelection()?.removeAllRanges();
              getSelection()?.addRange(range);
              copy.textContent = "已选中 · 按 Ctrl/Cmd+C";
            }
          });
        return;
      }
      const button = target.closest<HTMLButtonElement>("[data-reader-info]");
      if (button) {
        if (isCvHoverHeld(preview)) return;
        openExplicitPreview(button);
        return;
      }
      const sectionButton = target.closest<HTMLButtonElement>("[data-reader-section-info]");
      if (sectionButton) {
        const panel = document.getElementById(sectionButton.getAttribute("aria-controls")!);
        if (panel) {
          panel.hidden = !panel.hidden;
          sectionButton.setAttribute("aria-expanded", String(!panel.hidden));
          notifyReaderLayout("section-info");
        }
        return;
      }
      if (!target.closest(".tb-display")) setSettings(false);
      document.querySelectorAll<HTMLDetailsElement>("[data-reader-project][open]").forEach((project) => {
        if (!project.contains(target)) {
          project.open = false;
          notifyReaderLayout("project-info");
        }
      });
    },
    { signal },
  );
  document.addEventListener(
    "airi:search-reveal",
    (event) => {
      const evidence = (event.target as Element)?.closest<HTMLElement>(".section-evidence");
      if (evidence && !evidence.hidden) {
        evidence.parentElement
          ?.querySelector("[data-reader-section-info]")
          ?.setAttribute("aria-expanded", "true");
        notifyReaderLayout("evidence-reveal");
      }
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      // The search input owns Escape before document-level disclosures. A held
      // preview must survive closing that input and resume after search.
      if (event.target instanceof Element && event.target.closest("#search-box,#page-search-panel")) return;
      const guide = [...guides].reverse().find((guide) => guide.matches(":focus-within,:hover"));
      if (guide) {
        event.preventDefault();
        event.stopPropagation();
        guide.open = false;
        guide.querySelector<HTMLElement>(":scope > summary")?.focus({ preventScroll: true });
        return;
      }
      if (settings && !settings.hidden) {
        setSettings(false, true);
        event.preventDefault();
        event.stopPropagation();
      } else if (document.querySelector("[data-reader-project][open]")) {
        const project = document.querySelector<HTMLDetailsElement>("[data-reader-project][open]")!;
        project.open = false;
        project.querySelector<HTMLElement>("summary")?.focus();
        notifyReaderLayout("project-info");
        event.preventDefault();
        event.stopPropagation();
      } else if (!preview.hidden || loadingOwner) {
        const target =
          focusReturn ??
          owner?.closest(".nav-item,.reader-tree-row,[data-reader-preview]")?.querySelector<HTMLElement>("a");
        hidePreview(false, true);
        restoringFocus = true;
        target?.focus({ preventScroll: true });
        restoringFocus = false;
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true, signal },
  );
  async function showPreview(button: HTMLElement, explicit = false) {
    if (isCvHoverHeld(preview)) return;
    pending = null;
    timer = 0;
    const panel = button.matches(".nav-item")
      ? button.querySelector<HTMLElement>(":scope > .toc-details")
      : document.getElementById(button.dataset.readerInfo ?? "");
    const custom = readerPreview(button);
    if ((!panel && !custom) || owner !== button || (panel && !panel.hidden) || !previewOwnerAvailable(button))
      return;
    const request = ++previewRequest;
    preparation?.abort();
    const controller = new AbortController();
    preparation = controller;
    loadingOwner = button;
    if (panel)
      prepareOutlineDetail(button.closest(".nav-item,.reader-tree-row,[data-reader-preview]"), panel);
    let body: HTMLElement;
    try {
      body = custom ? await custom(controller.signal) : (panel!.cloneNode(true) as HTMLElement);
    } catch {
      if (request === previewRequest) hidePreview();
      return;
    }
    if (request !== previewRequest || owner !== button) return;
    if (!previewOwnerAvailable(button)) {
      hidePreview(true);
      return;
    }
    let rect = (
      button.closest(".nav-item,.reader-tree-row,[data-reader-preview]") ?? button
    ).getBoundingClientRect();
    body.hidden = false;
    body.removeAttribute("id");
    body.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
    if (panel && !hasOutlinePreviewFields(body)) {
      hidePreview();
      return;
    }
    // The SSR identity already contains both number and author topic.
    // Move that single identity into the preview heading; do not repeat it.
    const heading = body.querySelector<HTMLElement>(".toc-detail-number") ?? document.createElement("b");
    if (!heading.textContent)
      heading.textContent =
        button
          .closest(".nav-item,.reader-tree-row,[data-reader-preview]")
          ?.querySelector(".toc-section-topic")?.textContent ?? "章节信息";
    if (!body.querySelector(".toc-source-locations")) {
      const files = body.querySelectorAll(".toc-section-files > .toc-section-file");
      const lines = [...body.querySelectorAll(".toc-section-lines > .toc-section-line")];
      if (files.length === 1 && lines.length) {
        const file = files[0];
        const row = document.createElement("span");
        row.className = "toc-source-location";
        const ranges = document.createElement("span");
        ranges.className = "toc-source-ranges";
        ranges.setAttribute("aria-label", "行号范围");
        ranges.append(...lines);
        file.before(row);
        row.append(file, ranges);
        body.querySelector(".toc-section-lines")?.remove();
      }
    }
    preview.replaceChildren(heading, body);
    const screen = visibleViewportBounds();
    const contentBounds = intersectViewport(readerContentViewport(), screen);
    const margin = 12,
      start = screen.left + margin,
      end = screen.right - margin,
      top = contentBounds.top + margin,
      bottom = contentBounds.bottom - margin;
    if (bottom <= top || end <= start) return hidePreview();
    // A directory preview belongs beside the whole pane, never over its rows.
    const pane = button.closest<HTMLElement>("#pane-left,.pane");
    const paneRect = pane?.getBoundingClientRect() ?? rect;
    let left = Math.max(start, contentBounds.left + 8, paneRect.right + 8);
    const onRight = pane?.id === "pane-right";
    const right = Math.min(end, contentBounds.right - 8);
    if (onRight) left = Math.max(start, contentBounds.left + 8, right - 360);
    let width = Math.min(360, right - left);
    let withinPane = false;
    // On narrow overlays, keep explicit Alt+Enter / touch disclosure instead
    // of hiding the navigation behind an unreadably narrow hover card.
    if (width < 160) {
      if (!explicit) {
        hidePreview();
        return;
      }
      // Explicit disclosure can replace part of its own narrow pane, but must
      // not cover the map or another pane merely to meet a minimum width.
      left = Math.max(start, paneRect.left + 8);
      width = Math.min(360, Math.max(1, Math.min(end, paneRect.right - 8) - left));
      withinPane = true;
    }
    preview.setAttribute("role", explicit ? "dialog" : "complementary");
    preview.style.width = `${width}px`;
    preview.style.maxHeight = `${Math.max(1, Math.min(480, bottom - top))}px`;
    preview.style.visibility = "hidden";
    preview.style.left = `${left}px`;
    preview.style.top = `${top}px`;
    preview.hidden = false;
    if (typeof preview.showPopover === "function" && !preview.matches(":popover-open")) preview.showPopover();
    // A first hover can introduce glyphs absent from visible page text.
    // Keep this bounded preview hidden until its own face is ready, so
    // fallback text cannot flash before the final position is measured.
    const font = getComputedStyle(preview);
    await Promise.race([
      document.fonts
        .load(`${font.fontWeight} ${font.fontSize} ${font.fontFamily}`, preview.textContent ?? "")
        .catch(() => []),
      new Promise((resolve) => setTimeout(resolve, 160)),
    ]);
    if (request !== previewRequest || owner !== button || preview.hidden) return;
    if (!previewOwnerAvailable(button)) {
      hidePreview(true);
      return;
    }
    rect = (
      button.closest(".nav-item,.reader-tree-row,[data-reader-preview]") ?? button
    ).getBoundingClientRect();
    // Read the current owner and card after sizing, then publish the final position.
    const height = preview.getBoundingClientRect().height;
    const proposedTop = rect.top + height <= bottom ? rect.top : rect.bottom - height;
    preview.style.top = `${Math.max(top, Math.min(bottom - height, proposedTop))}px`;
    const placedTop = Number.parseFloat(preview.style.top);
    preview.style.setProperty("--reader-preview-bridge-left", `${onRight ? left + width : paneRect.right}px`);
    preview.style.setProperty("--reader-preview-bridge-top", `${Math.min(placedTop, rect.top)}px`);
    preview.style.setProperty(
      "--reader-preview-bridge-width",
      `${withinPane ? 0 : onRight ? Math.max(0, paneRect.left - left - width) : Math.max(0, left - paneRect.right)}px`,
    );
    preview.style.setProperty(
      "--reader-preview-bridge-height",
      `${Math.max(placedTop + height, rect.bottom) - Math.min(placedTop, rect.top)}px`,
    );
    preview.style.visibility = "";
    loadingOwner = null;
    if (explicit) {
      preview.tabIndex = -1;
      preview.focus({ preventScroll: true });
    }
    notifyReaderLayout("info-preview");
  }
  function openExplicitPreview(target: HTMLElement) {
    hidePreview();
    owner = target;
    focusReturn =
      target.closest(".nav-item,.reader-tree-row")?.querySelector<HTMLElement>("a,.reader-tree-label") ??
      target;
    void showPreview(target, true);
  }
  const infoButton = (target: Element | null) =>
    readerPreviewOwner(target) ??
    target?.closest<HTMLElement>(".nav-item:has(> a[aria-keyshortcuts='Alt+Enter'])") ??
    target?.closest<HTMLButtonElement>("[data-reader-info]") ??
    target
      ?.closest(".nav-item,.reader-tree-row,[data-reader-preview]")
      ?.querySelector<HTMLButtonElement>("[data-reader-info]") ??
    null;
  document.addEventListener(
    "focusin",
    (event) => {
      if (restoringFocus) return;
      if (preview.contains(event.target as Node)) {
        cancelTimer();
        return;
      }
      const row = (event.target as Element)?.closest(".nav-item,.reader-tree-row,[data-reader-preview]");
      if (row) focusReturn = event.target as HTMLElement;
      if (row) row.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    },
    { signal },
  );
  const queueClose = () => {
    cancelTimer();
    pending = "close";
    timer = window.setTimeout(() => {
      const row = owner?.closest(".nav-item,.reader-tree-row,[data-reader-preview]");
      if (preview.contains(document.activeElement) || row?.contains(document.activeElement)) {
        cancelTimer();
        return;
      }
      hidePreview();
    }, 260);
  };
  addEventListener(
    "airi:cv-hover-change",
    (event) => {
      if ((event as CustomEvent).detail?.previous === preview && !isCvHoverHeld(preview))
        queueMicrotask(queueClose);
    },
    { signal },
  );
  document.addEventListener(
    "focusout",
    (event) => {
      if (!owner) return;
      const row = owner.closest(".nav-item,.reader-tree-row,[data-reader-preview]"),
        next = event.relatedTarget as Node | null;
      if (next && (preview.contains(next) || row?.contains(next))) return;
      if (preview.matches(":hover") || row?.matches(":hover")) return;
      queueClose();
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.altKey && event.key === "Enter") {
        if (isCvHoverHeld(preview)) return;
        const button = infoButton(event.target as Element);
        if (button) {
          event.preventDefault();
          openExplicitPreview(button);
        }
      }
    },
    { signal },
  );
  let touchInfo = 0;
  let touchOwner: Element | null = null,
    touchConsumedUntil = 0;
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType !== "touch" || isCvHoverHeld(preview)) return;
      const button = infoButton(event.target as Element);
      if (button)
        touchInfo = window.setTimeout(() => {
          touchOwner = button.closest(".nav-item,.reader-tree-row,[data-reader-preview]");
          touchConsumedUntil = performance.now() + 750;
          openExplicitPreview(button);
        }, 500);
    },
    { signal },
  );
  document.addEventListener(
    "click",
    (event) => {
      if (
        event.isTrusted &&
        touchOwner?.contains(event.target as Node) &&
        performance.now() < touchConsumedUntil
      ) {
        event.preventDefault();
        event.stopPropagation();
        touchOwner = null;
      }
    },
    { capture: true, signal },
  );
  document.addEventListener(
    "contextmenu",
    (event) => {
      if (touchOwner?.contains(event.target as Node) && performance.now() < touchConsumedUntil)
        event.preventDefault();
    },
    { signal },
  );
  for (const type of ["pointerup", "pointercancel", "pointermove"])
    document.addEventListener(type, () => clearTimeout(touchInfo), { signal });
  // Hover is a transient preview, never a directory-height change.
  document.addEventListener(
    "pointerover",
    (event) => {
      if (event.pointerType !== "mouse" || isCvHoverHeld(preview)) return;
      if (preview.contains(event.target as Node)) {
        if (pending === "close") cancelTimer();
        return;
      }
      const button = infoButton(event.target as Element);
      if (!button) return;
      if (owner === button) {
        if (pending === "close") cancelTimer();
        if (!preview.hidden || pending === "open" || loadingOwner === button) return;
      }
      hidePreview();
      owner = button;
      focusReturn =
        button.closest(".nav-item,.reader-tree-row,[data-reader-preview]")?.querySelector<HTMLElement>("a") ??
        button;
      pending = "open";
      timer = window.setTimeout(() => {
        void showPreview(button);
      }, 120);
    },
    { signal },
  );
  document.addEventListener(
    "pointerout",
    (event) => {
      const from = event.target instanceof Element ? event.target : null;
      const to = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (
        !from?.closest(".nav-item,.reader-tree-row,[data-reader-info],[data-reader-preview]") &&
        !preview.contains(from)
      )
        return;
      if (
        to &&
        (preview.contains(to) ||
          owner?.closest(".nav-item,.reader-tree-row,[data-reader-preview]")?.contains(to))
      )
        return;
      queueClose();
    },
    { signal },
  );
  addEventListener(
    "scroll",
    (event) => {
      if (preview.contains(event.target as Node) || (!owner && !loadingOwner)) return;
      // Focusing a virtual result can finish scrolling after disclosure starts.
      // Keep its useful read while the owner remains visible; preparation
      // rechecks and places against the current box before showing the card.
      if (loadingOwner && previewOwnerAvailable(loadingOwner)) return;
      hidePreview();
    },
    { capture: true, passive: true, signal },
  );
  addEventListener("resize", () => hidePreview(true), { passive: true, signal });
  addEventListener("blur", () => hidePreview(), { signal });
  addEventListener("airi:bookmark-drag", () => hidePreview(), { signal });
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!owner) return;
      const target = event.target as Node | null;
      const row = owner.closest(".nav-item,.reader-tree-row,[data-reader-preview]") ?? owner;
      if (target && !preview.contains(target) && !row.contains(target)) hidePreview();
    },
    { capture: true, signal },
  );
  for (const type of ["airi:right-visibility", "airi:bookmarks-visibility", "airi:right-results-layout"])
    addEventListener(
      type,
      () => {
        queueMicrotask(() => {
          if (owner && !previewOwnerAvailable(owner)) hidePreview(true);
        });
      },
      { signal },
    );
  addEventListener(
    "airi:reader-layout",
    (event) => {
      const causes = (event as CustomEvent).detail?.reasons ?? [];
      if (causes.includes("topbar") && settingsHost?.closest(".topbar.hidden")) setSettings(false);
      if (
        owner &&
        Array.isArray(causes) &&
        causes.some((cause: string) =>
          ["panes", "map-bounds", "topbar", "bounds", "font-scale", "typography"].includes(cause),
        )
      )
        hidePreview(true);
    },
    { signal },
  );
  document.addEventListener(
    "toggle",
    (event) => {
      if ((event.target as Element)?.matches("[data-reader-project]")) notifyReaderLayout("project-info");
    },
    { capture: true, signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      hidePreview(false, true);
      clearTimeout(touchInfo);
      clearTimeout(settingsCloseTimer);
      if (!event.persisted) {
        lifetime.abort();
        preview.remove();
      }
    },
    { signal },
  );
}

/** One delegated disclosure for headings and truncated excerpt symbols. */
function initSectionMetadata(signal: AbortSignal): void {
  const opened = new Set<HTMLElement>();
  const rootOf = (node: EventTarget | null) =>
    node instanceof Element ? node.closest<HTMLElement>("[data-section-related]") : null;
  const panelOf = (root: HTMLElement) => root.querySelector<HTMLElement>(":scope > .section-evidence");
  const overflowOnly = (root: HTMLElement) => root.dataset.sectionRelated === "overflow";
  const previewOf = (root: HTMLElement) => root.querySelector<HTMLElement>(".ctx-symbol-name");
  const clipped = (preview: HTMLElement | null) =>
    !!preview?.clientWidth && preview.scrollWidth > preview.clientWidth;
  const createExcerptPanel = (root: HTMLElement, preview: HTMLElement) => {
    const panel = document.createElement("span");
    panel.className = "section-identity-field section-evidence";
    panel.dataset.searchIgnore = "";
    const sourceLabel = root.querySelector(".ctx-symbol-label");
    if (sourceLabel) {
      const label = sourceLabel.cloneNode(true) as HTMLElement;
      label.classList.replace("ctx-symbol-label", "section-identity-label");
      panel.append(label);
    }
    const symbols = document.createElement("span");
    symbols.className = "section-symbols section-secondary-symbols";
    for (const symbol of preview.querySelectorAll(":scope > [data-related-symbol]")) {
      const code = document.createElement("code");
      code.className = "section-symbol";
      code.append(...[...symbol.childNodes].map((node) => node.cloneNode(true)));
      symbols.append(code);
    }
    panel.append(symbols);
    root.append(panel);
    return panel;
  };
  const leaveTimers = new Map<HTMLElement, number>();
  const close = (root: HTMLElement, force = false) => {
    const heldPanel = panelOf(root);
    if (isCvHoverHeld(heldPanel)) {
      if (!force) return;
      dismissCvHover(heldPanel!);
    }
    clearTimeout(leaveTimers.get(root));
    leaveTimers.delete(root);
    if (!opened.delete(root)) return;
    delete root.dataset.sectionRelatedOpen;
    const panel = panelOf(root);
    if (panel) {
      if (panel.matches(":popover-open")) panel.hidePopover();
      panel.inert = true;
      panel.setAttribute("aria-hidden", "true");
      if (overflowOnly(root)) panel.remove();
    }
    root
      .querySelectorAll("[data-section-related-trigger]")
      .forEach((node) => node.setAttribute("aria-expanded", "false"));
    notifyReaderLayout("section-related-close");
  };
  const place = (root: HTMLElement) => {
    if (!root.isConnected) {
      close(root, true);
      return;
    }
    const panel = panelOf(root);
    if (!panel) return;
    if (root.closest("[hidden],[inert]")) {
      close(root, true);
      return;
    }
    if (isCvHoverHeld(panel)) return;
    if (overflowOnly(root) && !clipped(previewOf(root))) {
      close(root);
      return;
    }
    const rect = root.getBoundingClientRect(),
      bounds = intersectViewport(readerContentViewport()),
      top = bounds.top + 8,
      left = bounds.left + 8,
      right = bounds.right - 8,
      bottom = bounds.bottom - 8;
    if (
      right <= left ||
      rect.right <= left ||
      rect.left >= right ||
      rect.bottom <= top ||
      rect.top >= bottom ||
      root.closest("[hidden],[inert]")
    ) {
      close(root);
      return;
    }
    const available = Math.min(640, right - left);
    panel.style.setProperty("--section-related-width", available + "px");
    const width = panel.getBoundingClientRect().width;
    panel.style.left = Math.max(left, Math.min(right - width, rect.left)) + "px";
    const below = Math.max(0, bottom - rect.bottom - 4),
      above = Math.max(0, rect.top - top - 4);
    if (!below && !above) {
      close(root);
      return;
    }
    const up = below < Math.min(panel.scrollHeight, above);
    panel.dataset.relatedPlacement = up ? "above" : "below";
    panel.style.top = up ? "auto" : Math.max(top, rect.bottom + 4) + "px";
    panel.style.bottom = up ? Math.max(8, innerHeight - rect.top + 4) + "px" : "auto";
    panel.style.setProperty("--section-related-room", Math.max(1, up ? above : below) + "px");
  };
  const show = (root: HTMLElement, reason: string) => {
    let panel = panelOf(root);
    if (overflowOnly(root)) {
      const preview = previewOf(root);
      if (!preview || !clipped(preview)) {
        close(root);
        return;
      }
      panel ??= createExcerptPanel(root, preview);
    }
    if (!panel) return;
    clearTimeout(leaveTimers.get(root));
    leaveTimers.delete(root);
    for (const other of opened) if (other !== root) close(other);
    const changed = !opened.has(root);
    if (!changed) {
      if (root.dataset.sectionRelatedOpen !== reason) root.dataset.sectionRelatedOpen = reason;
      return;
    }
    opened.add(root);
    root.dataset.sectionRelatedOpen = reason;
    panel.popover = "manual";
    panel.inert = false;
    panel.setAttribute("aria-hidden", "false");
    if (!panel.matches(":popover-open")) panel.showPopover();
    root
      .querySelectorAll("[data-section-related-trigger]")
      .forEach((node) => node.setAttribute("aria-expanded", "true"));
    place(root);
    if (changed && opened.has(root)) notifyReaderLayout("section-related-open");
  };
  const closeUnlessKeyboard = (root: HTMLElement) => {
    clearTimeout(leaveTimers.get(root));
    leaveTimers.set(
      root,
      window.setTimeout(() => {
        leaveTimers.delete(root);
        if (
          root.matches(":hover") ||
          root.querySelector(":focus-visible") ||
          panelOf(root)?.matches(":hover,:focus-within")
        )
          return;
        close(root);
      }, 260),
    );
  };
  addEventListener(
    "airi:cv-hover-change",
    (event) => {
      const previous = (event as CustomEvent).detail?.previous;
      for (const root of opened)
        if (panelOf(root) === previous && !isCvHoverHeld(previous))
          queueMicrotask(() => closeUnlessKeyboard(root));
    },
    { signal },
  );
  document.addEventListener(
    "pointerover",
    (event) => {
      if (event.pointerType !== "mouse") return;
      const target = event.target instanceof Element ? event.target : null,
        root = rootOf(target);
      if (root && (target?.closest("[data-section-related-trigger]") || opened.has(root)))
        show(root, "hover");
    },
    { signal },
  );
  document.addEventListener(
    "pointerout",
    (event) => {
      if (event.pointerType !== "mouse") return;
      const root = rootOf(event.target);
      if (root && !(event.relatedTarget instanceof Node && root.contains(event.relatedTarget)))
        closeUnlessKeyboard(root);
    },
    { signal },
  );
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target instanceof HTMLElement ? event.target : null,
        root = rootOf(target);
      if (root && target?.matches("[data-section-related-trigger]:focus-visible")) show(root, "focus");
    },
    { signal },
  );
  document.addEventListener(
    "focusout",
    (event) => {
      const root = rootOf(event.target);
      if (
        root &&
        !(event.relatedTarget instanceof Node && root.contains(event.relatedTarget)) &&
        !root.matches(":hover")
      )
        close(root);
    },
    { signal },
  );
  let pointer = "mouse";
  document.addEventListener(
    "pointerdown",
    (event) => {
      pointer = event.pointerType;
    },
    { capture: true, signal },
  );
  // A clipped label and its panel are part of the excerpt's summary.
  // Let the shared disclosure handle their clicks before the block fold.
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const root = rootOf(target);
      if (
        root &&
        overflowOnly(root) &&
        (target?.closest(".section-evidence") ||
          (target?.closest("[data-section-related-trigger]") && clipped(previewOf(root))))
      )
        event.preventDefault();
    },
    { capture: true, signal },
  );
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null,
        root = rootOf(target);
      if (root && target?.closest("[data-section-related-trigger]")) {
        if (pointer === "touch") opened.has(root) ? close(root, true) : show(root, "touch");
        else show(root, "hover");
      } else
        for (const item of opened) {
          // The search button that reveals a result bubbles here in the same
          // click. Keep that disclosure available while navigating search results.
          if (item.dataset.sectionRelatedOpen === "search" && target?.closest("#search-box")) continue;
          if (!item.contains(target)) close(item);
        }
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      const target = event.target instanceof Element ? event.target : null,
        root = rootOf(target);
      if (
        root &&
        target?.matches("[data-section-related-trigger]") &&
        (!overflowOnly(root) || clipped(previewOf(root))) &&
        (event.key === "Enter" || event.key === " ")
      ) {
        event.preventDefault();
        opened.has(root) ? close(root, true) : show(root, "focus");
      } else if (event.key === "Escape" && opened.size) {
        for (const item of opened) close(item, true);
        event.preventDefault();
      }
    },
    { signal },
  );
  document.addEventListener(
    "airi:search-reveal",
    (event) => {
      const root = rootOf(event.target);
      if (root && (event.target as Element)?.closest(".section-evidence")) show(root, "search");
    },
    { signal },
  );
  addEventListener(
    "airi:search-clear",
    () => {
      for (const root of opened) if (root.dataset.sectionRelatedOpen === "search") close(root);
    },
    { signal },
  );
  document.addEventListener(
    "airi:content-evicting",
    (event) => {
      const scope = (event as CustomEvent).detail?.root as Node | undefined;
      for (const root of opened) if (!root.isConnected || scope?.contains(root)) close(root, true);
    },
    { signal },
  );
  addEventListener(
    "scroll",
    (event) => {
      for (const root of opened) {
        if (panelOf(root)?.contains(event.target as Node)) continue;
        if (root.dataset.sectionRelatedOpen === "search" || root.querySelector(":focus-visible")) place(root);
        else close(root);
      }
    },
    { capture: true, passive: true, signal },
  );
  addEventListener(
    "resize",
    () => {
      for (const root of opened) close(root);
    },
    { passive: true, signal },
  );
  for (const type of ["scroll", "resize"])
    window.visualViewport?.addEventListener(
      type,
      () => {
        for (const root of opened) place(root);
      },
      { passive: true, signal },
    );
  let layoutFrame = 0;
  addEventListener(
    "airi:reader-layout",
    (event) => {
      const causes: string[] = (event as CustomEvent).detail?.reasons ?? [];
      if (
        !opened.size ||
        !readerLayoutChangesGeometry(event) ||
        (causes.length && causes.every((reason) => reason.startsWith("section-related-")))
      )
        return;
      if (layoutFrame) return;
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0;
        let changed = false;
        for (const root of opened) {
          const panel = panelOf(root),
            before = panel?.getBoundingClientRect();
          place(root);
          const after = panel?.getBoundingClientRect();
          if (
            before &&
            after &&
            ["left", "top", "width", "height"].some(
              (name) => before[name as keyof DOMRect] !== after[name as keyof DOMRect],
            )
          )
            changed = true;
        }
        if (changed) notifyReaderLayout("section-related-bounds");
      });
    },
    { signal },
  );
  signal.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(layoutFrame);
      for (const root of opened) close(root, true);
      for (const timer of leaveTimers.values()) clearTimeout(timer);
      leaveTimers.clear();
    },
    { once: true },
  );
}
