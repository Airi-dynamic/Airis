import { readerTouchMedia } from "../reader/reader-layout-media";
import { presentation } from "../../shared/reader/reader-presentation";
import { pointerGestureKind } from "../overlay/pointer-ownership";
import { activeReadingSurface } from "../reader/reader-surface";
import { cvHoverSurface } from "../overlay/cv-hover";
import { cancelSearchFocus } from "../search/ui/focus";
import { DEFAULTS } from "../reader/preferences/defaults";
import { readerLayoutChangesGeometry, type ReaderRect } from "../reading/layout/reader-geometry";
import { visibleViewportBounds } from "../reading/layout/visible-viewport";
import {
  cvContentViewport,
  cvFigureScrollport,
  cvFigureViewport,
  cvTargetViewport,
} from "../overlay/cv-viewport";
import { $, isShortcutEditingTarget, viewportTextNodeAt } from "../util";
import { reticleScrollAction } from "./reticle-scroll-policy";
import { createScrollHitProof } from "./reticle-scroll-hit";

import { initReticlePresentation, mountPointerSight } from "./reticle-presentation";
import { createAnnotationView } from "./reticle-annotation";
import { cvOverlay } from "../overlay/cv-overlay";
import { createReticleLock } from "./reticle-lock";
import {
  createExcerptObserver,
  measureReticleTarget,
  tooLarge,
  reticleTargetRect,
} from "./reticle-target-geometry";
import { labelFor, onCodeControl, pickReticleTarget, pressControlFor } from "./reticle-targets";
import { createReticleSurvey } from "./reticle-survey";
import { createReticleGuides } from "./reticle-guides";
import { createReticlePreferences } from "./reticle-preferences";
import { excerptChrome, readerCodeExcerpt } from "../code/excerpt-interaction";
import { initReticleInspection } from "./reticle-inspection";
import { initImageInspection } from "./image-inspection";
import { PUBLIC_CONFIG } from "../../shared/public-config";
import { createReticleBehavior, type CvAction, type CvOwnership } from "./reticle-behavior";
import { createReticleFrame } from "./reticle-frame";
import { createContinuousMotion, type MotionFrame } from "./reticle-motion";
import { mountReticleCornerBeacons, mountViewportBeacons } from "../overlay/obstruction-beacon";

/** Coordinates reader input, ownership and motion. A hit is only a candidate
 * until the lock confirms it. Inspection and guides consume the confirmed
 * target and the current numeric frame independently. */
export function initReticle(): void {
  const hoverDevice = matchMedia("(any-hover: hover)");
  let tapToInspect = readerTouchMedia().matches && !hoverDevice.matches;
  const rc = DEFAULTS.reticleBehavior;
  const behavior = createReticleBehavior<Element>();
  const continuousMotion = createContinuousMotion();
  let autonomyActive = false;
  let responseTimer = 0;
  let selecting = false;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const box = $("reticle");
  const label = $("rt-label");
  const status = $("rt-status");
  if (!box || !label || !status) return;
  const touchBookmark = $<HTMLButtonElement>("btn-reticle-save-bookmark");
  const touchBookmarkLabel = touchBookmark?.querySelector("span");

  const links = document.querySelector<SVGSVGElement>("svg#reticle-links");
  const edgeIndicator = $("reticle-edge-indicator");
  const cvLayer = cvOverlay();
  for (const visual of [links, edgeIndicator, box]) if (visual) cvLayer.append(visual);
  const beaconVisibility = () => cvLayer.toggleAttribute("data-page-hidden", document.hidden);
  beaconVisibility();
  document.addEventListener("visibilitychange", beaconVisibility, { passive: true });
  addEventListener("pagehide", (event) => {
    if (!event.persisted) document.removeEventListener("visibilitychange", beaconVisibility);
  });
  const contentWrap = $("content-wrap");
  const article = contentWrap?.querySelector<HTMLElement>("article.content");
  addEventListener("airi:reader-layout", (event) => {
    if (!readerLayoutChangesGeometry(event)) return;
    // Overlay visibility can change without resizing the underlying article.
    // Invalidate the cached clip and redraw even when the pointer stays still.
    invalidateExploration();
    invalidateScrollHit();
    guides.invalidate();
    if (tapToInspect && lock.target) scrollGeometryDirty = true;
    schedule();
    guides.track(80);
    placeCallouts();
  });

  mountReticleCornerBeacons(box);
  mountViewportBeacons(cvLayer);
  initReticlePresentation(box, [links, edgeIndicator]);
  const panOrigin = document.createElement("div");
  panOrigin.className = "reticle reticle-pan-origin manual-lock pointer-press";
  panOrigin.hidden = true;
  const skin = box.querySelector(".cv-motion-skin");
  if (skin) panOrigin.append(skin.cloneNode(true));
  box.before(panOrigin);
  const annotation = createAnnotationView(box, Boolean(article));
  const pointerSight = mountPointerSight(box);
  const linePointer = () =>
    hasPointer && !tapToInspect && !lock.region && !onCodeControl(lock.target, pointerElement)
      ? { x: cursorX, y: cursorY }
      : undefined;
  const inspection =
    article &&
    initReticleInspection(article, annotation, {
      enabled: () => prefs.followLine,
      touch: () => tapToInspect,
      pointer: linePointer,
    });
  if (article) initImageInspection(box, annotation.setImageScan);
  /* 指针移动、拖框和锁定状态都可能在相邻帧给出相同文案。直接重复设置
     textContent 会产生 DOM mutation，继而触发下方的文字测量与同步布局读取。
     幂等写入可避免空闲移动期间产生无效布局工作。 */
  const setCalloutText = (node: HTMLElement, text: string) => {
    if (node.textContent !== text) node.textContent = text;
  };
  const controls = createReticlePreferences(box, links, cvLayer, (previous) => {
    applyEnabled();
    if (previous.autoTarget !== prefs.autoTarget) autoTargetChanged();
    if (previous.sight !== prefs.sight) sightChanged();
    if (previous.motionSpeedPercent !== prefs.motionSpeedPercent && enabled && !lock.target && !lock.region)
      startIdle();
  });
  const prefs = controls.values;
  let enabled = prefs.preferredEnabled && activeReadingSurface() !== "terminal";
  const embeddingFrame = window.frameElement;
  let ownsPointerSurface = window.parent === window;
  let delegatedFrame: HTMLIFrameElement | null = null;
  cvLayer.toggleAttribute("data-reticle-suspended", !ownsPointerSurface);
  let searchOwns = false;
  let raf = 0;
  let cursorX = innerWidth * 0.5,
    cursorY = innerHeight * 0.5;
  let lastX = cursorX,
    lastY = cursorY;
  let hasPointer = false;
  let idleTimer = 0;
  let lastMoveAt = performance.now();
  let dragStartX = cursorX,
    dragStartY = cursorY;
  let dragActive = false;
  const heldPointerFrame = (x: number, y: number) => {
    const width = 38,
      height = 26;
    return {
      x: Math.min(innerWidth - width - 8, Math.max(8, x - width / 2)),
      y: Math.min(innerHeight - height - 8, Math.max(8, y - height / 2)),
      width,
      height,
    };
  };
  let panOriginFrame: ReturnType<typeof heldPointerFrame> | null = null;
  type PressSession = {
    pointerId: number;
    mode: "control" | "text" | "region";
    target: Element | null;
    capture: Element | null;
  };
  let pressSession: PressSession | null = null;
  let pressGeneration = 0;
  let pressTrackingRaf = 0;
  let captureLossRaf = 0;
  const pressedControl = () => (pressSession?.mode === "control" ? pressSession.target : null);
  const clearPressSession = () => {
    pressGeneration++;
    pressSession = null;
    cancelAnimationFrame(pressTrackingRaf);
    cancelAnimationFrame(captureLossRaf);
    pressTrackingRaf = captureLossRaf = 0;
    box.removeAttribute("data-cv-press");
    if (panOriginFrame) {
      panOriginFrame = null;
      panOrigin.hidden = true;
      links?.classList.remove("viewport-pan");
    }
  };
  let pointerPressActive = false;
  let pointerPressStartedAt = 0;
  let pointerHoldTimer = 0;
  let pointerClickTimer = 0;
  let idleReadyAt = 0;
  let visibilityTimer = 0;
  let modeTimer = 0;
  const pick = (start: Element | null, allowDiagramBackground = false) =>
    pickReticleTarget(start, lock.target, article, allowDiagramBackground);

  let pointerFigure: HTMLElement | null = null;
  let visible = false;
  let savedTouchTarget: Element | null = null;
  let pendingTouchTarget: Element | null = null;
  const syncTouchBookmark = () => {
    if (!touchBookmark || !touchBookmarkLabel) return;
    const canSave = Boolean(
      !presentation.holdToBookmark &&
      tapToInspect &&
      enabled &&
      lock.confirmed &&
      lock.target?.isConnected &&
      article?.contains(lock.target),
    );
    touchBookmark.hidden = !canSave;
    if (!canSave) {
      savedTouchTarget = pendingTouchTarget = null;
      return;
    }
    const saved = savedTouchTarget === lock.target;
    const pending = pendingTouchTarget === lock.target;
    touchBookmark.disabled = saved || pending;
    setCalloutText(touchBookmarkLabel, saved ? "已保存书签" : pending ? "正在保存" : "保存书签");
  };
  touchBookmark?.addEventListener("click", () => {
    const selected = lock.target;
    if (!selected || !lock.confirmed || !article?.contains(selected)) return;
    pendingTouchTarget = selected;
    syncTouchBookmark();
    dispatchEvent(
      new CustomEvent("airi:bookmark-capture", {
        detail: {
          target: selected,
          kind: labelFor(selected),
          onComplete: (saved: boolean) => {
            if (pendingTouchTarget !== selected) return;
            pendingTouchTarget = null;
            if (saved) savedTouchTarget = selected;
            syncTouchBookmark();
          },
        },
      }),
    );
  });
  // Regular page scrolling changes the target rectangle. Only viewport events
  // change the screen bounds used to clip the reticle and its guides.
  let screenBounds: ReaderRect | null = null;
  const screenViewport = () => (screenBounds ??= visibleViewportBounds());
  const contentViewport = () => cvContentViewport(screenViewport());
  const figureViewport = (element: HTMLElement) => cvFigureViewport(element, screenViewport());
  const annotationViewport = (element: Element) => cvTargetViewport(element, false, screenViewport());
  const activeFigure = () =>
    lock.region
      ? null
      : lock.target
        ? cvFigureScrollport(lock.target)
        : pointerFigure?.isConnected
          ? pointerFigure
          : null;
  const hideEdgeIndicator = () => {
    edgeIndicator?.classList.remove("on");
    edgeIndicator?.removeAttribute("data-edge");
  };
  const showEdgeIndicator = (edge: "top" | "bottom", bounds: ReaderRect) => {
    if (!edgeIndicator || bounds.right <= bounds.left || bounds.bottom <= bounds.top) return;
    edgeIndicator.dataset.edge = edge;
    edgeIndicator.style.left = `${bounds.left.toFixed(2)}px`;
    edgeIndicator.style.top = `${(edge === "top" ? bounds.top : bounds.bottom - 3).toFixed(2)}px`;
    edgeIndicator.style.width = `${(bounds.right - bounds.left).toFixed(2)}px`;
    edgeIndicator.classList.add("on");
  };
  const clearMotionSkin = () => {
    box.removeAttribute("data-cv-motion");
  };
  const stopFreeMotion = () => {
    clearTimeout(idleTimer);
    idleTimer = 0;
    continuousMotion.suspend();
    autonomyActive = false;
    clearMotionSkin();
    idleReadyAt = performance.now() + PUBLIC_CONFIG.reader.reticleBehavior.timers.resumeMs;
    box.style.translate = "0px 0px";
  };

  /* `idle` 只标记当前语义状态；扫描、文字、角标和连线并不依赖该类
     才启用，因此状态切换不会重启动画或制造样式抖动。 */
  const restartIdleVisual = () => {
    box.classList.add("idle");
  };

  const measureCalloutText = () => annotation.invalidate();
  const calloutViewport = () => (lock.target ? annotationViewport(lock.target) : contentViewport());
  function placeCallouts(bounds = calloutViewport()) {
    if (!travel.current) return;
    const { x, y, width, height } = travel.current;
    annotation.render({ left: x, top: y, width, height }, bounds);
  }
  let scrollGeometryDirty = false;
  const travel = createReticleFrame(
    (now) => {
      if (!enabled || !ownsPointerSurface || searchOwns || document.hidden) return "pause";
      if (reducedMotion.matches) return "reduce";
      return {
        lock: !!lock.target || lock.region,
        speed: prefs.motionSpeedPercent / 100,
        roam: idleGoal(now),
      };
    },
    ({ x, y, width, height }, { moved, resized }) => {
      // Read the camera once before applying the new transform to the DOM.
      const bounds = calloutViewport();
      guides.paint();
      if (moved) box.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
      if (resized) {
        box.style.width = `${width.toFixed(2)}px`;
        box.style.height = `${height.toFixed(2)}px`;
      }
      syncPointerSight();
      placeCallouts(bounds);
    },
  );
  const guides = createReticleGuides(
    links,
    screenViewport,
    () => enabled && ownsPointerSurface && !searchOwns && (!tapToInspect || !!lock.target),
    () => ({
      frame: visible ? travel.current : null,
      panOrigin: panOriginFrame,
      figure: activeFigure(),
      locked: lock.confirmed,
      moving: travel.moving,
      beacons: prefs.beaconsEnabled,
    }),
  );
  const prepareLockMotion = (intentAt = performance.now()) => {
    invalidateExploration();
    travel.beginLock(intentAt);
    behavior.suspend();
    continuousMotion.suspend();
    autonomyActive = false;
    clearMotionSkin();
    /* 锁定是自由运动的硬语义边界：保留当前可见矩形以维持位置连续，但清除
       惯性速度与 idle 目标偏移。后续只由快速、单调、无回弹的轨迹接管。 */
    clearTimeout(idleTimer);
    idleTimer = 0;
  };
  const syncPointerSight = () => {
    if (!travel.current) return;
    const { x: geometryX, y: geometryY, width: geometryWidth, height: geometryHeight } = travel.current;
    const x = cursorX - geometryX;
    const y = cursorY - geometryY;
    const auto =
      lock.confirmed &&
      lock.target &&
      prefs.autoTarget &&
      hasPointer &&
      !tapToInspect &&
      !lock.pinned &&
      !lock.region;
    const inside = x >= 0 && x <= geometryWidth && y >= 0 && y <= geometryHeight;
    const separated = Math.hypot(x - geometryWidth / 2, y - geometryHeight / 2) > 19;
    const pre = readerCodeExcerpt(lock.target);
    const chrome = pre && excerptChrome(pointerElement, pre);
    const overMap = chrome?.matches(".rt-pair-strip");
    pointerSight(
      !!auto &&
        !pressedControl() &&
        separated &&
        !onCodeControl(lock.target, pointerElement) &&
        (overMap || (inside && !chrome)),
      x,
      y,
    );
  };
  const survey = createReticleSurvey(pick, screenViewport);
  const invalidateExploration = survey.invalidate;
  const explorationViewport = () => survey.viewport(cursorX, cursorY, activeFigure());
  const autonomyRadius = () => {
    const leash = rc.autonomy.leash;
    if (!hasPointer) return leash.minRadiusPx;
    return Math.max(
      leash.minRadiusPx,
      Math.min(leash.maxRadiusPx, (Math.min(innerWidth, innerHeight) * leash.radiusVmin) / 100),
    );
  };
  const observeNearby = (radius: number) =>
    lock.target || lock.region || searchOwns
      ? []
      : survey.sample(radius, explorationViewport(), cursorX, cursorY);

  const applyMotionSkin = (sample: MotionFrame) => {
    if (box.dataset.cvMotion !== sample.dominantIntent) box.dataset.cvMotion = sample.dominantIntent;
  };
  const respond = (action: CvAction) => {
    if (panOriginFrame || (tapToInspect && !lock.target)) return;
    invalidateExploration();
    continuousMotion.suspend();
    autonomyActive = false;
    clearMotionSkin();
    behavior.interact(action);
    if (!enabled || !ownsPointerSurface || searchOwns) return;
    const state = behavior.step({
      ownership: "user-follow",
      candidates: () => [],
      position: travel.current ?? { x: cursorX, y: cursorY },
    });
    if (box.dataset.cvBehavior !== state.phase) box.dataset.cvBehavior = state.phase;
    setCalloutText(
      label,
      lock.region
        ? "REGION"
        : lock.pinned
          ? labelFor(lock.pinned)
          : lock.target
            ? labelFor(lock.target)
            : state.label,
    );
    setCalloutText(status, state.status);
    if (!responseTimer)
      responseTimer = window.setTimeout(() => {
        responseTimer = 0;
        if (!enabled || !ownsPointerSurface || searchOwns) return;
        if (lock.target || lock.region) renderLockStatus();
        else schedule();
      }, 450);
    if (!lock.target && !lock.region) {
      schedule();
      delayIdle(rc.autonomy.quietMs);
    }
  };
  const idleGoal = (now: number): MotionFrame | undefined => {
    const allowed =
      !lock.target &&
      !lock.region &&
      !pointerPressActive &&
      !dragActive &&
      !searchOwns &&
      !selecting &&
      now >= idleReadyAt &&
      document.visibilityState === "visible" &&
      !reducedMotion.matches;
    const ownership: CvOwnership = !enabled
      ? "disabled"
      : document.visibilityState !== "visible"
        ? "background"
        : searchOwns
          ? "search"
          : lock.region
            ? "manual"
            : lock.pinned
              ? "pinned"
              : lock.target
                ? "auto-lock"
                : allowed
                  ? "autonomous"
                  : "user-follow";
    const radius = autonomyRadius();
    let state = behavior.step({
      ownership,
      candidates: () => observeNearby(radius),
      position: travel.current ?? { x: cursorX, y: cursorY },
      moving: now - lastMoveAt < 100,
    });
    if (
      state.observation?.target &&
      (!state.observation.target.isConnected || state.observation.target.closest("[hidden]"))
    ) {
      behavior.invalidate(state.observation.key);
      state = behavior.step({
        ownership,
        candidates: () => observeNearby(radius),
        position: travel.current ?? { x: cursorX, y: cursorY },
        moving: false,
      });
    }
    const attention = state.observation ? state.observation.kind : "pointer";
    if (box.dataset.cvAttention !== attention) box.dataset.cvAttention = attention;
    const sector = state.observation ? String(state.observation.sector) : "pointer";
    if (box.dataset.cvSector !== sector) box.dataset.cvSector = sector;
    if (!lock.target && !lock.region) {
      setCalloutText(label, state.label);
      setCalloutText(status, state.status);
    }
    if (!state.active || !state.motion) {
      if (box.dataset.cvBehavior !== state.phase) box.dataset.cvBehavior = state.phase;
      if (autonomyActive) {
        continuousMotion.suspend();
        autonomyActive = false;
        clearMotionSkin();
      }
      return;
    }
    const viewport = explorationViewport(),
      w = rc.freeSize.widthPx,
      h = rc.freeSize.heightPx;
    const bounds = {
      left: viewport.left + 8,
      top: viewport.top + 8,
      width: Math.max(0, viewport.right - viewport.left - w - 16),
      height: Math.max(0, viewport.bottom - viewport.top - h - 16),
    };
    const home = {
      x: Math.max(bounds.left, Math.min(bounds.left + bounds.width, cursorX - w / 2)),
      y: Math.max(bounds.top, Math.min(bounds.top + bounds.height, cursorY - h / 2)),
    };
    if (!autonomyActive) {
      continuousMotion.sync(travel.current ?? home, travel.velocity, now);
      autonomyActive = true;
    }
    const sample = continuousMotion.step({
      now,
      home,
      leashRadius: radius,
      bounds,
      intent: state.motion,
      speedScale: prefs.motionSpeedPercent / 100,
    });
    applyMotionSkin(sample);
    if (box.dataset.cvBehavior !== sample.dominantIntent) box.dataset.cvBehavior = sample.dominantIntent;
    return sample;
  };

  const setGeometry = (x: number, y: number, width: number, height: number) => {
    const animate =
      visible &&
      !reducedMotion.matches &&
      !pressedControl() &&
      !lock.target?.hasAttribute("data-minimap-handle") &&
      (!lock.region || travel.handingOff) &&
      !box.classList.contains("geometry-freeze");
    const viewportMoved = scrollGeometryDirty;
    scrollGeometryDirty = false;
    if (travel.aim({ x, y, width: Math.max(0, width), height: Math.max(0, height) }, animate, viewportMoved))
      guides.track(180);
  };
  measureCalloutText();
  const captionWeightState = () =>
    document.documentElement.dataset.appearance === "instrument" &&
    ["locked", "pinned"].includes(box.dataset.cvState ?? "");
  let captionWeight = captionWeightState();
  const refreshCallouts = (metricsChanged = false) => {
    const weight = captionWeightState();
    if (metricsChanged || weight !== captionWeight) measureCalloutText();
    captionWeight = weight;
    placeCallouts();
  };
  // Text changes need new canvas widths, which the annotation already keys by
  // text. Dropping its font cache here also re-read both label rectangles after
  // every ACQUIRING/LOCK/status mutation and forced unrelated reader layout.
  const calloutObserver = new MutationObserver(() => refreshCallouts());
  calloutObserver.observe(label, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  calloutObserver.observe(status, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  const tokenCaption = box.querySelector(".rt-token-status");
  if (tokenCaption)
    calloutObserver.observe(tokenCaption, { childList: true, attributes: true, attributeFilter: ["hidden"] });
  // Instrument captions become semibold for an explicit/confirmed lock.
  // Presentation publishes that state after the target class transition.
  calloutObserver.observe(box, { attributes: true, attributeFilter: ["data-cv-state"] });

  // Explicit handoffs freeze the same logical frame used by the SVG guides.
  const freezeVisualGeometry = () => {
    const frame = travel.current ?? box.getBoundingClientRect();
    box.classList.add("geometry-freeze");
    travel.stop();
    stopFreeMotion();
    setGeometry(frame.x, frame.y, frame.width, frame.height);
  };

  const delayIdle = (ms = rc.autonomy.quietMs) => {
    if (tapToInspect) return;
    const wait = Math.max(ms, rc.autonomy.quietMs);
    idleReadyAt = performance.now() + wait;
    clearTimeout(idleTimer);
    idleTimer = window.setTimeout(startIdle, wait + 8);
  };

  /* 空闲并不是另一段动画，而是让统一动力系统开始追逐连续移动的巡游目标。
     blend 从 0 平滑长到 1，所以跟随回摆尚未结束时就能无缝获得新的横向力。 */
  const startIdle = () => {
    idleTimer = 0;
    if (
      tapToInspect ||
      !enabled ||
      !ownsPointerSurface ||
      lock.target ||
      lock.region ||
      document.hidden ||
      reducedMotion.matches
    )
      return;
    const wait = idleReadyAt - performance.now();
    if (wait > 1) {
      idleTimer = window.setTimeout(startIdle, wait + 4);
      return;
    }
    travel.resume();
    guides.track();
  };

  const observeExcerpt = createExcerptObserver(() => {
    scrollGeometryDirty = true;
    schedule();
  });

  const lock = createReticleLock((owner) => {
    observeExcerpt(owner);
    syncTouchBookmark();
    if (owner) {
      behavior.remember(owner);
      setCalloutText(label, labelFor(owner));
    }
    box.dataset.cvPhase = lock.acquiring ? "acquiring" : "idle";
    box.classList.toggle("locked", lock.confirmed);
    box.classList.toggle("persistent-lock", !!lock.pinned);
    box.classList.toggle("manual-lock", lock.region);
    renderLockStatus();
    guides.track(lock.confirmed ? 40 : 0);
  });
  const lockStatus = () => {
    if (pressedControl()) return dragActive ? "CONTROL DRAG" : "CONTROL LOCK";
    if (lock.region) return panOriginFrame ? "PAN" : "POINTER LOCK";
    if (lock.pinned) return "PINNED TARGET";
    if (lock.confirmed) return "FOCUS LOCKED";
    return lock.acquiring ? "ACQUIRING" : "AREA SCAN";
  };
  const renderLockStatus = () => {
    syncPointerSight();
    setCalloutText(status, lockStatus());
  };

  const update = () => {
    raf = 0;
    if (!ownsPointerSurface || searchOwns) return;
    const currentControl = pressedControl() ?? lock.target;
    const sidebarControl =
      !!currentControl?.closest(
        '#pane-right,#search-box,#div-right,#right-edge,[data-scroll-region="right"]',
      ) ||
      (!!document.getElementById("app")?.classList.contains("right-overlay-open") &&
        !!currentControl?.closest("#reading-map"));
    box.toggleAttribute("data-workspace-target", sidebarControl);
    links?.toggleAttribute("data-workspace-target", sidebarControl);
    edgeIndicator?.toggleAttribute("data-workspace-target", sidebarControl);
    if (!enabled) {
      hideEdgeIndicator();
      return;
    }
    const control = pressedControl();
    if (control && (!control.isConnected || control.closest("[hidden], [inert]"))) {
      releasePointerInteraction();
      return;
    }
    if (lock.region) {
      hideEdgeIndicator();
      box.classList.remove("content-clipped", "target-offscreen");
      const dx = cursorX - dragStartX,
        dy = cursorY - dragStartY;
      if (panOriginFrame) {
        const { x, y, width, height } = panOriginFrame;
        setGeometry(x + dx, y + dy, width, height);
        setCalloutText(label, "VIEWPORT");
        setCalloutText(status, "PAN");
      } else {
        const region = dragActive && (Math.abs(dx) > 5 || Math.abs(dy) > 5);
        if (region) {
          const x = Math.min(innerWidth - 8, Math.max(8, Math.min(dragStartX, cursorX)));
          const y = Math.min(innerHeight - 8, Math.max(8, Math.min(dragStartY, cursorY)));
          setGeometry(x, y, Math.max(8, Math.abs(dx)), Math.max(8, Math.abs(dy)));
        } else {
          const { x, y, width, height } = heldPointerFrame(cursorX, cursorY);
          setGeometry(x, y, width, height);
        }
        setCalloutText(label, region ? "DRAG ROI" : "POINTER ROI");
        setCalloutText(status, region ? "REGION LOCK" : "POINTER LOCK");
      }
      if (!visible) {
        box.classList.add("on");
        visible = true;
      }
      return;
    }
    if (!lock.target || !lock.target.isConnected) {
      hideEdgeIndicator();
      box.classList.remove("content-clipped", "target-offscreen");
      if (lock.target) {
        lock.release();
        restartIdleVisual();
      }
      if (tapToInspect) {
        box.classList.remove("on");
        visible = false;
        travel.stop();
        guides.stop();
        return;
      }
      const figure = activeFigure();
      const bounds = figure
        ? figureViewport(figure)
        : { left: 12, top: 12, right: innerWidth - 12, bottom: innerHeight - 12 };
      const w = Math.min(rc.freeSize.widthPx, Math.max(0, bounds.right - bounds.left));
      const h = Math.min(rc.freeSize.heightPx, Math.max(0, bounds.bottom - bounds.top));
      const x = Math.max(bounds.left, Math.min(bounds.right - w, cursorX - w / 2));
      const y = Math.max(bounds.top, Math.min(bounds.bottom - h, cursorY - h / 2));
      setGeometry(x, y, w, h);
      if (!visible) {
        box.classList.add("on");
        visible = true;
      }
      startIdle();
      return;
    }
    const abandonHiddenTarget = () => {
      if (lock.confirmed) return false;
      lock.release();
      restartIdleVisual();
      schedule();
      delayIdle(0);
      return true;
    };
    const frame = measureReticleTarget(
      lock.target,
      control ? "control" : lock.pinned ? "pinned" : "hover",
      screenViewport(),
    );
    if (frame.kind === "unavailable-control") {
      releasePointerInteraction();
      return;
    }
    if (frame.kind === "oversized") {
      if (retarget(null)) schedule();
      return;
    }
    if (frame.kind !== "visible") {
      const indicate = frame.kind === "offscreen" && lock.confirmed;
      if (indicate) {
        showEdgeIndicator(frame.edge, frame.bounds);
        box.classList.remove("content-clipped");
        box.classList.add("target-offscreen");
        guides.stop();
      } else {
        hideEdgeIndicator();
        if (abandonHiddenTarget()) return;
      }
      box.classList.remove("on");
      visible = false;
      return;
    }
    hideEdgeIndicator();
    box.classList.remove("target-offscreen");
    box.classList.toggle("content-clipped", frame.clipped);
    setGeometry(frame.left, frame.top, frame.width, frame.height);
    if (!visible) {
      box.classList.add("on");
      visible = true;
      guides.track();
    }
  };
  const schedule = () => {
    if (!raf && ownsPointerSurface) raf = requestAnimationFrame(update);
  };

  // The compositor has already moved the surface. Reconcile the frame and
  // its guides in this paint, even if a previous pick left an update queued.
  const followSurface = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    update();
  };
  addEventListener("airi:minimap-frame", () => {
    if (!enabled || !lock.target?.hasAttribute("data-minimap-handle")) return;
    followSurface();
  });
  let lastRetargetAt = Number.NEGATIVE_INFINITY;
  let queuedRetargetTimer = 0;
  let pendingRetarget: { element: Element | null; intentAt: number } | null = null;
  const cancelRetarget = () => {
    clearTimeout(queuedRetargetTimer);
    queuedRetargetTimer = 0;
    pendingRetarget = null;
  };
  const retarget = (el: Element | null, intentAt = performance.now()): boolean => {
    if (!enabled || lock.region || pressedControl() || lock.pinned || el === lock.target) return false;
    cancelRetarget();
    lastRetargetAt = performance.now();
    if (lock.target) behavior.remember(lock.target);
    if (el) {
      prepareLockMotion(intentAt);
      box.classList.remove("idle");
      setCalloutText(label, "TARGET ROI");
      lock.acquire(el);
    } else {
      lock.release();
      restartIdleVisual();
      setCalloutText(status, "AREA SCAN");
    }
    box.style.translate = "0px 0px";
    /* 连线不随状态关闭；下一次 setGeometry 会用四角时间轴连续接管端点。 */
    guides.track();
    if (!el) delayIdle();
    return true;
  };

  // A null element is a real request to release, distinct from no request.
  const queuePointerRetarget = (element: Element | null, intentAt: number): boolean => {
    if (element === lock.target) {
      cancelRetarget();
      return false;
    }
    const wait = rc.retargetIntervalMs - (performance.now() - lastRetargetAt);
    if (wait <= 0) return retarget(element, intentAt);
    pendingRetarget = { element, intentAt };
    if (!queuedRetargetTimer)
      queuedRetargetTimer = window.setTimeout(() => {
        const pending = pendingRetarget;
        pendingRetarget = null;
        queuedRetargetTimer = 0;
        if (pending && retarget(pending.element, pending.intentAt)) schedule();
      }, wait + 1);
    return false;
  };

  // A stationary pointer does not need to acquire every paragraph passing under it.
  const scrollSettleMs = 120;
  let scrollSettleTimer = 0;
  let pickRaf = 0;
  let pickRequestedAt = 0;
  let pointerElement: Element | null = null;
  const scrollHit = createScrollHitProof<Element>(
    () => ({ x: scrollX, y: scrollY }),
    (element) => element.isConnected,
  );
  // This observer lives only while one trusted hit is waiting to be consumed.
  // A pending synchronous mutation also rejects the proof before its callback.
  const hitMutations = new MutationObserver(() => invalidateScrollHit());
  function invalidateScrollHit() {
    scrollHit.invalidate();
    hitMutations.disconnect();
  }
  const recordScrollHit = (event: PointerEvent) => {
    hitMutations.disconnect();
    if (pressSession || !(event.target instanceof Element) || !event.isTrusted) {
      scrollHit.invalidate();
      return;
    }
    scrollHit.record(event.target, true);
    hitMutations.observe(document.documentElement, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true,
    });
  };
  const schedulePick = () => {
    if (tapToInspect || !enabled || !ownsPointerSurface || searchOwns || scrollSettleTimer) return;
    // The bounded lock animation includes the frame spent resolving intent.
    // Starting its clock inside the RAF adds a display cycle to convergence.
    pickRequestedAt = performance.now();
    if (pickRaf) return;
    pickRaf = requestAnimationFrame(() => {
      pickRaf = 0;
      if (!hasPointer) return;
      if (!enabled || !ownsPointerSurface || searchOwns || scrollSettleTimer) return;
      if (lock.region || pressedControl()) {
        schedule();
        return;
      }
      if (lock.pinned?.isConnected) return;
      if (lock.pinned) lock.release();
      /* mousemove 的 event.target 就是 pointer-events:none 的 CV 层下方命中
         元素。优先复用它，避免每帧再做一次 elementFromPoint hit-test。 */
      const source = pointerElement?.isConnected
        ? pointerElement
        : document.elementFromPoint(cursorX, cursorY);
      pointerElement = source;
      pointerFigure = cvFigureScrollport(source);
      const changed = prefs.autoTarget ? queuePointerRetarget(pick(source), pickRequestedAt) : retarget(null);
      if (changed) {
        /* 拾取回调本来就在 rAF 内，直接读取一次新目标矩形并提交首个追踪步，
           避免 schedule() 再排一帧造成高速指针下约 16ms 的固定额外滞后。 */
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        update();
      }
      /* 同一对象内的高频 mousemove 复用现有几何；换目标、空闲跟随或手动
         ROI 时才请求新的几何帧。 */
      if (!changed && !lock.target) schedule();
    });
  };
  // 滚动会改变静止指针下方的 DOM 命中对象，但浏览器不会因此派发 mousemove。
  // 普通 hover 锁定必须重新 hit-test 并释放/切换目标；只有中键 pin 和左键
  // 手动 ROI 可以跨滚动保持。否则旧目标会像粘在页面上一样跟随滚动。
  document.addEventListener(
    "scroll",
    (event) => {
      if (!enabled) return;
      if (tapToInspect) {
        if (
          !lock.target ||
          searchOwns ||
          (event.target instanceof Element && !event.target.contains(lock.target))
        )
          return;
        // A tap chooses a reading object. Keep that object through the native
        // drag and momentum, matching its geometry without the acquisition spring.
        guides.invalidate();
        scrollGeometryDirty = true;
        followSurface();
        return;
      }
      const nativeHit = scrollHit.consume(event.target === document, hitMutations.takeRecords().length > 0);
      hitMutations.disconnect();
      guides.invalidate();
      // A different token under a stationary pointer is still the same
      // excerpt. Keep its scan and sticky map mounted throughout the scroll.
      if (
        lock.confirmed &&
        lock.target &&
        hasPointer &&
        !searchOwns &&
        !panOriginFrame &&
        readerCodeExcerpt(lock.target)
      ) {
        const underPointer = document.elementFromPoint(cursorX, cursorY);
        if (underPointer && pick(underPointer) === lock.target) {
          pointerElement = underPointer;
          scrollGeometryDirty = true;
          schedule();
          return;
        }
      }
      if (panOriginFrame || searchOwns) return;
      const action = reticleScrollAction({
        hasPointer,
        pointerLock: lock.region || Boolean(pressedControl()),
        pinnedTarget: Boolean(lock.pinned),
      });
      if (action === "reacquire") {
        // Inner scrolling changes hit testing only inside that scrollport.
        // Document scrolling leaves fixed reader chrome in place; a following
        // sidebar's own scroll event still reacquires its virtual row.
        const affected =
          !pointerElement?.isConnected ||
          (event.target instanceof Element
            ? event.target.contains(pointerElement)
            : !pointerElement.closest("#topbar,.tb-restore,#pane-left,#pane-right,.reader-workspace-tabs"));
        if (!affected) return;
        if (nativeHit && nativeHit === pointerElement && !scrollSettleTimer) {
          scrollGeometryDirty = true;
          schedule();
          return;
        }
        if (!scrollSettleTimer) {
          cancelRetarget();
          if (pickRaf) cancelAnimationFrame(pickRaf);
          pickRaf = 0;
          respond("scroll");
          if (retarget(null)) schedule();
        }
        pointerElement = null;
        clearTimeout(scrollSettleTimer);
        scrollSettleTimer = window.setTimeout(() => {
          scrollSettleTimer = 0;
          pointerElement = null;
          schedulePick();
        }, scrollSettleMs);
      } else if (action === "release") {
        pointerElement = null;
        if (retarget(null)) schedule();
      } else {
        scrollGeometryDirty = true;
        guides.track(50);
        schedule();
      }
    },
    { passive: true, capture: true },
  );
  addEventListener(
    "resize",
    () => {
      screenBounds = null;
      respond("reacquire");
      annotation.invalidate();
      guides.invalidate();
      guides.track(260);
      schedule();
    },
    { passive: true },
  );
  const visualViewportChanged = () => {
    screenBounds = null;
    if (!enabled || (tapToInspect && !lock.target)) return;
    guides.invalidate();
    scrollGeometryDirty = true;
    if (tapToInspect) followSurface();
    else {
      schedule();
      guides.track(80);
    }
  };
  for (const type of ["resize", "scroll"])
    window.visualViewport?.addEventListener(type, visualViewportChanged, { passive: true });
  document.addEventListener(
    "scrollend",
    () => {
      if (tapToInspect && lock.target) visualViewportChanged();
    },
    { passive: true },
  );
  addEventListener("pageshow", visualViewportChanged, { passive: true });
  const refreshFigureScan = (changed: Element) => {
    const figure = activeFigure();
    if (!enabled || searchOwns || !figure || (!changed.contains(figure) && !figure.contains(changed))) return;
    invalidateExploration();
    invalidateScrollHit();
    guides.invalidate();
    scrollGeometryDirty = true;
    if (!tapToInspect && !lock.pinned) {
      pointerElement = null;
      schedulePick();
    }
    schedule();
    guides.track(80);
  };
  document.addEventListener(
    "airi:figure-camera",
    (event) => {
      if (event.target instanceof Element) refreshFigureScan(event.target);
    },
    true,
  );
  addEventListener("airi:presentation-commit", (event) => {
    const root = (event as CustomEvent<{ root?: Element }>).detail?.root;
    if (root instanceof Element) refreshFigureScan(root);
  });
  addEventListener("airi:code-overlay-closed", (event) => {
    const excerpt = readerCodeExcerpt(lock.target);
    if (
      !excerpt ||
      !hasPointer ||
      event.target !== excerpt.parentElement?.querySelector(".airi-code-viewport")
    )
      return;
    pointerElement = null;
    schedulePick();
  });
  new MutationObserver((records) => {
    // The two color palettes share callout metrics. A theme click must not
    // force the whole reading layout merely to remeasure the same labels.
    if (records.some((record) => record.attributeName === "data-appearance")) refreshCallouts(true);
    schedule();
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-appearance"],
  });
  const syncPointer = (e: MouseEvent | PointerEvent) => {
    if (tapToInspect || ("pointerType" in e && e.pointerType === "touch") || !claimPointerSurface(e)) return;
    if (searchOwns) return;
    if (!enabled) return;
    hasPointer = true;
    const nextPointerElement = e.target instanceof Element ? e.target : null;
    const pointerElementChanged = nextPointerElement !== pointerElement;
    pointerElement = nextPointerElement;
    if (pointerElementChanged) pointerFigure = cvFigureScrollport(nextPointerElement);
    const previousX = cursorX,
      previousY = cursorY;
    if (e.clientX !== previousX || e.clientY !== previousY) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = 0;
      respond(pressedControl() ? (dragActive ? "drag" : "hold") : "follow");
    }
    lastX = cursorX = e.clientX;
    lastY = cursorY = e.clientY;
    if (lock.confirmed) syncPointerSight();
    if (panOriginFrame) {
      schedule();
      return;
    }
    if (box.classList.contains("passive")) box.classList.remove("passive");
    const now = performance.now();
    const dt = Math.max(4, Math.min(80, now - lastMoveAt));
    const instantSpeed = Math.hypot(e.clientX - previousX, e.clientY - previousY) / dt;
    travel.followPointer(instantSpeed);
    lastMoveAt = now;
    /* 稳定目标内的大多数 mousemove 到此即可结束：更新最后坐标，只有跨入
       新 DOM 元素时才排一次拾取。避免每个像素移动都访问时钟、速度滤波、
       Math.hypot 与计时器，即使浏览器为巨大文档派发了密集输入也保持 O(1)。 */
    if (lock.target && !lock.region && !pointerPressActive) {
      if (pointerElementChanged && !lock.pinned) schedulePick();
      return;
    }
    /* 无目标时，鼠标移动先让自主转向立即退场；respond 维护唯一的巡游唤醒
       计时器，普通跟随弹簧继续追逐新的鼠标中心。 */
    if (!lock.target && !lock.region) {
      idleReadyAt = now + PUBLIC_CONFIG.reader.reticleBehavior.timers.resumeMs;
      setCalloutText(status, "AREA SCAN");
    }
    if (pointerPressActive && !dragActive && Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) > 6) {
      dragActive = true;
      clearTimeout(pointerHoldTimer);
      box.classList.remove("pointer-hold");
      box.classList.add("pointer-drag");
      respond("drag");
    }
    /* 浏览器会为同一个 DOM 节点内的每个像素移动派发 mousemove。目标节点
       未变且已有识别目标时无需再排一个 rAF 做整套 closest 匹配。 */
    // An owned ROI has no target to pick. Queue its geometry directly instead
    // of spending one frame in the picker and scheduling a second frame there.
    if (pressedControl() || lock.region) schedule();
    else if (pointerElementChanged || !lock.target) schedulePick();
  };

  const beginPointerFeedback = (e: PointerEvent) => {
    pointerPressActive = true;
    pointerPressStartedAt = performance.now();
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragActive = false;
    clearTimeout(pointerHoldTimer);
    clearTimeout(pointerClickTimer);
    box.classList.remove("pointer-click", "pointer-hold", "pointer-drag");
    box.classList.add("pointer-press");
    pointerHoldTimer = window.setTimeout(() => {
      if (!enabled || !pointerPressActive || dragActive) return;
      box.classList.add("pointer-hold");
      if (pressedControl()) setCalloutText(status, "CONTROL HOLD");
      else if (lock.region) setCalloutText(status, "HOLD LOCK");
    }, PUBLIC_CONFIG.reader.reticleBehavior.timers.holdMs);
  };

  const finishPointerFeedback = (decorateClick: boolean) => {
    const isClick =
      decorateClick && pointerPressActive && !dragActive && performance.now() - pointerPressStartedAt < 420;
    pointerPressActive = false;
    clearTimeout(pointerHoldTimer);
    box.classList.remove("pointer-press", "pointer-hold", "pointer-drag");
    if (!isClick || !enabled) return;
    // 下一帧重新加类即可重播点击装饰；不能用 offsetWidth 强制刷新整篇文档。
    box.classList.remove("pointer-click");
    requestAnimationFrame(() => {
      if (enabled && !pointerPressActive && !searchOwns) box.classList.add("pointer-click");
    });
    clearTimeout(pointerClickTimer);
    pointerClickTimer = window.setTimeout(
      () => box.classList.remove("pointer-click"),
      PUBLIC_CONFIG.reader.reticleBehavior.timers.pointerFeedbackMs,
    );
  };

  addEventListener(
    "click",
    (event) => {
      if (
        !tapToInspect ||
        !enabled ||
        searchOwns ||
        !event.isTrusted ||
        !event.detail ||
        !claimPointerSurface(event)
      )
        return;
      const origin = event.target instanceof Element ? event.target : null;
      if (touchBookmark && origin && touchBookmark.contains(origin)) return;
      if (onCodeControl(lock.target, origin)) return;
      if (lock.confirmed && inspection?.focus(event)) return;
      const excerpt = readerCodeExcerpt(lock.target);
      if (excerpt && excerptChrome(origin, excerpt)) return;
      // An annotated cover can be inspected while its enclosing summary still toggles normally.
      const annotatedImage = origin?.closest("img[data-image-inspection]");
      const candidate =
        origin &&
        article?.contains(origin) &&
        !event.defaultPrevented &&
        getSelection()?.isCollapsed &&
        (annotatedImage || !pressControlFor(origin))
          ? (annotatedImage ?? pick(origin))
          : null;
      const next = candidate && article?.contains(candidate) && candidate !== lock.target ? candidate : null;
      if (next && !lock.target) {
        const { clientX: x, clientY: y } = event;
        const { x: left, y: top, width, height } = heldPointerFrame(x, y);
        travel.seed({ x: left, y: top, width, height });
      }
      if (retarget(next)) {
        inspection?.prepareTap(next, event);
        schedule();
      }
    },
    { passive: true },
  );
  const trackPressedControl = () => {
    pressTrackingRaf = 0;
    if (!pressedControl() || !enabled || searchOwns || document.hidden) return;
    // One coalesced target rect per frame, only for this active gesture. This
    // also follows transforms/resize while the pointer itself remains still.
    schedule();
    pressTrackingRaf = requestAnimationFrame(trackPressedControl);
  };
  const bindPressedControl = (control: Element) => {
    if (!pressSession) return;
    pressSession.mode = "control";
    pressSession.target = control;
    cancelRetarget();
    travel.stop();
    stopFreeMotion();
    prepareLockMotion();
    box.dataset.cvPress = "control";
    box.classList.remove("idle", "passive", "geometry-freeze");
    lock.pressControl(control);
    if (!pressTrackingRaf) trackPressedControl();
    schedule();
  };
  const bindPressedRegion = () => {
    if (!pressSession || lock.region) return;
    pressSession.mode = "region";
    pressSession.target = null;
    box.dataset.cvPress = "region";
    freezeVisualGeometry();
    box.classList.remove("idle", "passive");
    cancelRetarget();
    lock.selectRegion();
    requestAnimationFrame(() => {
      if (!enabled || !lock.region) return;
      box.classList.remove("geometry-freeze");
      schedule();
    });
  };
  addEventListener("airi:viewport-pan-start", (event) => {
    const { pointerId, clientX, clientY } = (event as CustomEvent<PointerEvent>).detail;
    if (!enabled || !pressSession || pointerId !== pressSession.pointerId || panOriginFrame) return;
    bindPressedRegion();
    panOriginFrame = heldPointerFrame(dragStartX, dragStartY);
    const { x, y, width, height } = panOriginFrame;
    panOrigin.style.width = `${width}px`;
    panOrigin.style.height = `${height}px`;
    panOrigin.style.transform = `translate(${x}px, ${y}px)`;
    panOrigin.dataset.sight = prefs.sight;
    panOrigin.hidden = false;
    cursorX = lastX = clientX;
    cursorY = lastY = clientY;
    dragActive = true;
    clearTimeout(pointerHoldTimer);
    box.dataset.cvPress = "pan";
    box.classList.remove("pointer-drag");
    box.classList.add("pointer-hold");
    guides.track();
    schedule();
  });
  const enterPointerLock = (e: PointerEvent) => {
    if (e.isPrimary && e.pointerType === "touch") switchPointerMode(true);
    if (
      tapToInspect ||
      e.pointerType === "touch" ||
      !enabled ||
      lock.pinned ||
      pressSession ||
      e.button !== 0 ||
      !e.isPrimary ||
      !claimPointerSurface(e)
    )
      return;
    // This capture listener precedes the current search's input listener.
    // Relinquish search now so this same press can own a control, selection,
    // or graph ROI instead of losing its first gesture at the handoff.
    if (searchOwns) cancelSearchFocus();
    const origin = e.composedPath().find((node) => node instanceof Element) as Element | undefined;
    const excerpt = readerCodeExcerpt(lock.target);
    const hit = e.target instanceof Element ? e.target : null;
    if (onCodeControl(lock.target, hit)) return;
    const control = pressControlFor(origin ?? null);
    // Inspect a scope in the current lock without starting a new drag box.
    // Monaco still receives its native selection and scrolling events.
    if (lock.confirmed && !control && inspection?.focus(e)) return;
    if (excerpt && excerptChrome(origin ?? null, excerpt)) return;
    if (!control && origin?.closest(".topbar, .tb-restore")) return;
    cursorX = lastX = e.clientX;
    cursorY = lastY = e.clientY;
    hasPointer = true;
    pointerElement = origin ?? null;
    // Native text selection must retain pointer ownership across descendant spans.
    const mode = control ? "control" : viewportTextNodeAt(e.clientX, e.clientY) ? "text" : "region";
    pressGeneration++;
    pressSession = {
      pointerId: e.pointerId,
      mode,
      target: control,
      capture: null,
    };
    box.dataset.cvPress = mode;
    beginPointerFeedback(e);
    if (control) {
      bindPressedControl(control);
      return;
    }
    if (mode === "text") return;
    // Visual ROI does not need to capture: doing so steals native drag/selection
    // from controls that acquire their own pointer later in pointerdown.
    bindPressedRegion();
  };
  const releasePointerInteraction = (e?: PointerEvent, decorateClick = false) => {
    if (e && (!pressSession || e.pointerId !== pressSession.pointerId)) return;
    const active = pointerPressActive || lock.region || pressSession !== null;
    finishPointerFeedback(decorateClick);
    clearPressSession();
    const generation = pressGeneration;
    if (!active) return;
    freezeVisualGeometry();
    dragActive = false;
    // pointerup can still target the capture owner after the pointer has left it.
    pointerElement = null;
    if (
      e &&
      e.type !== "pointercancel" &&
      e.clientX >= 0 &&
      e.clientY >= 0 &&
      e.clientX < innerWidth &&
      e.clientY < innerHeight
    ) {
      cursorX = lastX = e.clientX;
      cursorY = lastY = e.clientY;
    }
    lock.release();
    requestAnimationFrame(() => {
      if (!enabled || searchOwns || pressSession || lock.pinned || generation !== pressGeneration) return;
      box.classList.remove("geometry-freeze");
      box.style.translate = "0px 0px";
      restartIdleVisual();
      schedulePick();
      schedule();
      if (!prefs.autoTarget) delayIdle();
    });
  };
  addEventListener("pointerdown", enterPointerLock, {
    passive: true,
    capture: true,
  });
  addEventListener("pointerup", (e) => releasePointerInteraction(e, true), {
    passive: true,
    capture: true,
  });
  addEventListener("pointercancel", (e) => releasePointerInteraction(e), {
    passive: true,
    capture: true,
  });
  addEventListener("airi:pointer-ownership", (event) => {
    const detail = (event as CustomEvent<{ pointerId: number }>).detail;
    // Virtual eviction and controller disposal can end a pan without another
    // physical pointer event, including owners that did not request capture.
    if (pressSession && detail?.pointerId === pressSession.pointerId) releasePointerInteraction();
  });
  addEventListener(
    "pointermove",
    (e) => {
      if (!pressSession || e.pointerId !== pressSession.pointerId) return;
      if (!(e.buttons & 1)) {
        releasePointerInteraction(e);
        return;
      }
      syncPointer(e);
    },
    { passive: true, capture: true },
  );
  addEventListener(
    "gotpointercapture",
    (e) => {
      if (!pressSession || e.pointerId !== pressSession.pointerId || !(e.target instanceof Element)) return;
      pressSession.capture = e.target;
      if (pointerGestureKind(e.pointerId) !== "viewport-pan" && !pressedControl())
        bindPressedControl(pressControlFor(e.target) ?? e.target);
    },
    { passive: true, capture: true },
  );
  addEventListener(
    "lostpointercapture",
    (e) => {
      if (!pressSession || e.pointerId !== pressSession.pointerId || pressSession.capture !== e.target)
        return;
      const session = pressSession;
      session.capture = null;
      cancelAnimationFrame(captureLossRaf);
      // A capture transfer sends lost before got; allow the new owner to arrive.
      captureLossRaf = requestAnimationFrame(() => {
        captureLossRaf = 0;
        if (pressSession === session && !session.capture) releasePointerInteraction();
      });
    },
    { passive: true, capture: true },
  );
  addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        releasePointerInteraction();
        if (tapToInspect && retarget(null)) schedule();
        if (!searchOwns && !isShortcutEditingTarget(e.target) && cvHoverSurface(lock.pinned))
          releasePinnedTarget();
      }
    },
    { passive: true, capture: true },
  );
  addEventListener("pagehide", () => releasePointerInteraction(), {
    passive: true,
  });
  addEventListener("contextmenu", () => releasePointerInteraction(), {
    passive: true,
    capture: true,
  });

  const releasePinnedTarget = () => {
    if (!lock.pinned) return;
    hideEdgeIndicator();
    freezeVisualGeometry();
    lock.release();
    requestAnimationFrame(() => {
      if (!enabled) return;
      box.classList.remove("geometry-freeze");
      box.style.translate = "0px 0px";
      schedulePick();
      if (!prefs.autoTarget) {
        restartIdleVisual();
        schedule();
        delayIdle();
      }
    });
  };
  function switchPointerMode(touch: boolean) {
    if (tapToInspect === touch) return;
    releasePointerInteraction();
    if (lock.pinned) releasePinnedTarget();
    tapToInspect = touch;
    retarget(null);
    if (touch) {
      stopFreeMotion();
      travel.stop();
      guides.stop();
    }
    syncTouchBookmark();
    schedule();
  }

  addEventListener("airi:cv-hover-dismiss", (event) => {
    const surface = (event as CustomEvent).detail?.surface;
    if (surface instanceof Element && lock.pinned && surface.contains(lock.pinned)) releasePinnedTarget();
  });

  /* 书签跳转完整交接 CV 状态。直接采用跳转目的元素并清理瞬时状态，
     避免绑定正在隐藏的书签按钮；跨页或无目的元素时恢复空闲运动。 */
  const resumeAfterBookmarkJump = (event: Event) => {
    const detail = (event as CustomEvent<{ target?: Element }>).detail;
    const destination = detail?.target instanceof Element && detail.target.isConnected ? detail.target : null;
    clearTimeout(pointerHoldTimer);
    freezeVisualGeometry();
    dragActive = false;
    pointerPressActive = false;
    clearPressSession();
    cancelRetarget();
    lock.release();
    box.classList.remove(
      "passive",
      "idle",
      "cv-exiting",
      "mode-auto-on",
      "mode-auto-off",
      "pointer-press",
      "pointer-hold",
      "pointer-drag",
      "pointer-click",
    );
    if (!enabled) return;
    box.classList.remove("cv-disabled");
    if (destination) {
      prepareLockMotion();
      setCalloutText(label, labelFor(destination));
      lock.acquire(destination);
    } else {
      setCalloutText(label, "SEARCH ROI");
      setCalloutText(status, "AREA SCAN");
      restartIdleVisual();
    }
    requestAnimationFrame(() => {
      if (!enabled) return;
      box.classList.remove("geometry-freeze");
      box.style.translate = "0px 0px";
      box.classList.add("on");
      visible = true;
      guides.track();
      schedule();
      if (!destination) delayIdle(0);
    });
  };
  window.addEventListener("airi:bookmark-jump", resumeAfterBookmarkJump);
  window.addEventListener("airi:search-state", (event) => {
    const detail = (
      event as CustomEvent<{
        active: boolean;
        frame?: { left: number; top: number; width: number; height: number };
      }>
    ).detail;
    invalidateExploration();
    if (detail.active) releasePointerInteraction();
    if (tapToInspect && detail.active && retarget(null)) schedule();
    searchOwns = Boolean(detail.active);
    behavior.suspend();
    continuousMotion.suspend();
    autonomyActive = false;
    clearMotionSkin();
    if (lock.acquiring) lock.release();
    clearTimeout(pointerHoldTimer);
    clearTimeout(idleTimer);
    cancelRetarget();
    if (searchOwns) {
      travel.pause();
      guides.pause();
    } else if (enabled) {
      if (detail.frame) {
        const { left: x, top: y, width, height } = detail.frame;
        travel.seed({ x, y, width, height }, true);
        scrollGeometryDirty = false;
      }
      annotation.invalidate();
      schedule();
      guides.track(180);
      if (!lock.target && !lock.region) delayIdle(0);
    }
  });

  /* 中键锁定只负责 CV 状态，并把语义目标投递给书签缓存。再次点击同一
     目标解除；点击另一个目标则直接切换锁定并生成/刷新对应书签。 */
  const togglePinnedTarget = (e: PointerEvent) => {
    if (tapToInspect || !enabled || e.button !== 1 || !claimPointerSurface(e)) return;
    // 源码标签的中键负责关闭，不同时生成书签。
    if (e.target instanceof Element && e.target.closest(".reader-workspace-tabs")) return;
    releasePointerInteraction();
    e.preventDefault();
    const origin = document.elementFromPoint(e.clientX, e.clientY);
    const hover = cvHoverSurface(origin);
    const candidate = hover ?? pick(origin, true);
    if (lock.pinned && (!candidate || candidate === lock.pinned)) {
      if (searchOwns) cancelSearchFocus();
      releasePinnedTarget();
      return;
    }
    if (!candidate || (!hover && tooLarge(reticleTargetRect(candidate)))) {
      if (searchOwns) cancelSearchFocus();
      return;
    }
    freezeVisualGeometry();
    cancelRetarget();
    prepareLockMotion();
    cursorX = lastX = e.clientX;
    cursorY = lastY = e.clientY;
    hasPointer = true;
    box.classList.remove("idle", "passive");
    // Retain the clicked surface before search restores its previous layout.
    lock.pin(candidate);
    if (searchOwns) cancelSearchFocus();
    window.dispatchEvent(
      new CustomEvent("airi:bookmark-capture", {
        detail: { target: candidate, kind: labelFor(candidate) },
      }),
    );
    requestAnimationFrame(() => {
      if (!enabled || lock.pinned !== candidate) return;
      box.classList.remove("geometry-freeze");
      box.style.translate = "0px 0px";
      schedule();
    });
  };
  addEventListener("pointerdown", togglePinnedTarget, {
    passive: false,
    capture: true,
  });
  addEventListener(
    "auxclick",
    (e) => {
      if (enabled && (e as MouseEvent).button === 1) e.preventDefault();
    },
    { passive: false, capture: true },
  );
  // Layout/scroll can change the native hit without a mousemove. A trusted
  // pointerover records the window position already sampled by the browser;
  // pointermove supplies the same provenance for ordinary pointer movement.
  addEventListener(
    "pointerover",
    (event) => {
      if (tapToInspect || event.pointerType === "touch") return;
      recordScrollHit(event);
      if (!pressSession) syncPointer(event);
    },
    { passive: true, capture: true },
  );
  addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "touch") return;
      if (tapToInspect && hoverDevice.matches && event.pointerType === "mouse" && event.isTrusted) {
        switchPointerMode(false);
        syncPointer(event);
      }
      if (!tapToInspect) recordScrollHit(event);
    },
    { passive: true, capture: true },
  );
  // Mouse compatibility events also recover hovering after window focus changes.
  addEventListener(
    "mousemove",
    (e) => {
      if (!pressSession) syncPointer(e);
    },
    { passive: true, capture: true },
  );
  addEventListener(
    "mouseenter",
    (e) => {
      if (!pressSession) syncPointer(e);
    },
    { passive: true, capture: true },
  );
  function releaseHover() {
    hasPointer = false;
    pointerElement = null;
    pointerFigure = null;
    invalidateExploration();
    invalidateScrollHit();
    releasePointerInteraction();
    if (!lock.pinned) retarget(null);
    cancelRetarget();
    clearTimeout(responseTimer);
    responseTimer = 0;
    if (raf) cancelAnimationFrame(raf);
    if (pickRaf) cancelAnimationFrame(pickRaf);
    raf = pickRaf = 0;
    syncPointerSight();
  }
  // Only a handoff to another reader surface should retire this overlay.
  // A lost pointer leaves a valid last position for the normal idle motion.
  function coastAtLastPointer() {
    if (!ownsPointerSurface || !enabled || tapToInspect || searchOwns) return;
    releaseHover();
    schedule();
    if (!lock.pinned) delayIdle(0);
    guides.track();
  }
  function suspendPointerSurface() {
    if (!ownsPointerSurface) return;
    ownsPointerSurface = false;
    cvLayer.setAttribute("data-reticle-suspended", "");
    releaseHover();
    behavior.suspend();
    travel.stop();
    stopFreeMotion();
    guides.stop();
    hideEdgeIndicator();
  }
  function claimPointerSurface(e: MouseEvent | PointerEvent): boolean {
    if (e.target instanceof HTMLIFrameElement) {
      suspendPointerSurface();
      return false;
    }
    if (
      document.hidden ||
      e.clientX < 0 ||
      e.clientY < 0 ||
      e.clientX >= innerWidth ||
      e.clientY >= innerHeight
    ) {
      coastAtLastPointer();
      return false;
    }
    if (!ownsPointerSurface) {
      releaseDelegatedSurface();
      ownsPointerSurface = true;
      cvLayer.removeAttribute("data-reticle-suspended");
      guides.invalidate();
      scrollGeometryDirty = true;
      yieldParentSurface();
      schedule();
      guides.track(80);
    }
    return true;
  }
  function yieldParentSurface() {
    if (embeddingFrame)
      window.parent.dispatchEvent(new CustomEvent("airi:cv-child-pointer", { detail: embeddingFrame }));
  }
  function releaseDelegatedSurface() {
    const previousFrame = delegatedFrame;
    delegatedFrame = null;
    previousFrame?.contentDocument?.defaultView?.dispatchEvent(new Event("airi:cv-parent-pointer"));
  }
  addEventListener("airi:cv-parent-pointer", () => {
    releaseDelegatedSurface();
    suspendPointerSurface();
  });
  addEventListener("airi:cv-child-pointer", (event) => {
    const child = (event as CustomEvent).detail;
    if (!(child instanceof HTMLIFrameElement) || child.ownerDocument !== document || !child.isConnected)
      return;
    if (delegatedFrame !== child) {
      releaseDelegatedSurface();
      delegatedFrame = child;
    }
    suspendPointerSurface();
    yieldParentSurface();
  });
  document.addEventListener(
    "pointerout",
    (event) => {
      if (event.pointerType === "touch") return;
      if (!pressSession?.capture && event.relatedTarget instanceof HTMLIFrameElement) suspendPointerSurface();
    },
    { passive: true, capture: true },
  );
  document.addEventListener(
    "pointerleave",
    (event) => {
      if (event.pointerType === "touch") return;
      if (!pressSession?.capture) coastAtLastPointer();
    },
    { passive: true },
  );
  const reacquire = () => {
    if (document.visibilityState !== "visible") {
      coastAtLastPointer();
      return;
    }
    if (!ownsPointerSurface) return;
    guides.track();
    box.classList.remove("passive");
    if (hasPointer) schedulePick();
    else schedule();
    if (!lock.target && !lock.region) startIdle();
  };
  addEventListener("focus", reacquire, { passive: true });
  addEventListener("pageshow", reacquire, { passive: true });
  addEventListener("blur", coastAtLastPointer, { passive: true });
  document.addEventListener("visibilitychange", reacquire, { passive: true });
  document.addEventListener(
    "toggle",
    (event) => {
      if (lock.target && event.target instanceof Element && event.target.contains(lock.target)) {
        guides.invalidate();
        scrollGeometryDirty = true;
      }
      if (enabled && !pressedControl() && !lock.pinned && prefs.autoTarget && hasPointer)
        retarget(pick(document.elementFromPoint(lastX, lastY)));
      schedule(); // retarget 在目标未变时不重画，但矩形高度可能已变
    },
    { capture: true, passive: true },
  );
  // 其余布局位移（图片加载/字号缩放等）：正文尺寸一变就跟随重画
  const resizeTarget = article ?? document.querySelector(".content");
  if (resizeTarget) new ResizeObserver(schedule).observe(resizeTarget);

  const renderControls = () => {
    controls.render(enabled);
    refreshCallouts();
    guides.track();
  };

  const disableReticle = () => {
    if (!enabled) return;
    invalidateExploration();
    freezeVisualGeometry();
    enabled = false;
    behavior.suspend();
    clearTimeout(idleTimer);
    idleTimer = 0;
    clearTimeout(responseTimer);
    responseTimer = 0;
    dragActive = false;
    pointerPressActive = false;
    clearPressSession();
    lock.release();
    clearTimeout(modeTimer);
    cancelRetarget();
    clearTimeout(scrollSettleTimer);
    scrollSettleTimer = 0;
    clearTimeout(pointerHoldTimer);
    clearTimeout(pointerClickTimer);
    if (raf) cancelAnimationFrame(raf);
    if (pickRaf) cancelAnimationFrame(pickRaf);
    raf = pickRaf = 0;
    box.classList.remove(
      "idle",
      "passive",
      "cv-entering",
      "mode-auto-on",
      "mode-auto-off",
      "pointer-press",
      "pointer-hold",
      "pointer-drag",
      "pointer-click",
      "content-clipped",
      "target-offscreen",
    );
    box.classList.add("cv-exiting");
    setCalloutText(status, "CV OFFLINE");
    clearTimeout(visibilityTimer);
    visibilityTimer = window.setTimeout(() => {
      if (enabled) return;
      box.classList.remove("cv-exiting", "geometry-freeze", "on");
      box.classList.add("cv-disabled");
      visible = false;
    }, PUBLIC_CONFIG.reader.reticleBehavior.timers.visibilityMs);
    hideEdgeIndicator();
    guides.stop();
    renderControls();
  };

  const enableReticle = () => {
    if (enabled) return;
    enabled = true;
    clearTimeout(visibilityTimer);
    if (tapToInspect) {
      box.classList.remove("cv-disabled", "cv-exiting", "geometry-freeze");
      renderControls();
      return;
    }
    const { widthPx: w, heightPx: h } = rc.freeSize;
    const x = Math.max(0, Math.min(innerWidth - w - 12, Math.max(12, cursorX - w / 2)));
    const y = Math.max(0, Math.min(innerHeight - h - 12, Math.max(12, cursorY - h / 2)));
    // 隐藏期间先无过渡地把逻辑矩形放到最近光标处，避免重新开启时从上一个
    // 大型目标的位置执行过渡。
    box.classList.add("geometry-freeze");
    setGeometry(x, y, w, h);
    box.style.translate = "0px 0px";
    box.classList.remove(
      "cv-disabled",
      "cv-exiting",
      "mode-auto-on",
      "mode-auto-off",
      "pointer-press",
      "pointer-hold",
      "pointer-drag",
      "pointer-click",
    );
    box.classList.add("on", "cv-entering");
    restartIdleVisual();
    respond("mode");
    visible = true;
    guides.track();
    requestAnimationFrame(() => {
      if (enabled) box.classList.remove("geometry-freeze");
    });
    visibilityTimer = window.setTimeout(() => {
      if (!enabled) return;
      box.classList.remove("cv-entering");
      schedulePick();
      delayIdle(80);
    }, PUBLIC_CONFIG.reader.reticleBehavior.timers.clickMs);
    renderControls();
  };

  const applyEnabled = () => {
    const next = prefs.preferredEnabled && activeReadingSurface() !== "terminal";
    if (next !== enabled) next ? enableReticle() : disableReticle();
    else renderControls();
  };
  addEventListener("airi:reader-surface", applyEnabled);
  const autoTargetChanged = () => {
    respond("mode");
    if (!enabled) return;
    clearTimeout(modeTimer);
    box.classList.remove("mode-auto-on", "mode-auto-off");
    box.classList.add(prefs.autoTarget ? "mode-auto-on" : "mode-auto-off");
    setCalloutText(status, prefs.autoTarget ? "AUTO TARGET ON" : "AUTO TARGET OFF");
    modeTimer = window.setTimeout(() => {
      box.classList.remove("mode-auto-on", "mode-auto-off");
      renderLockStatus();
    }, PUBLIC_CONFIG.reader.reticleBehavior.timers.modeMs);
    if (lock.region || lock.pinned) {
      schedule();
      return;
    }
    if (!prefs.autoTarget) {
      if (retarget(null)) schedule();
    } else schedulePick();
  };
  const sightChanged = () => {
    if (!enabled) return;
    respond("mode");
    box.classList.remove("mode-sight");
    requestAnimationFrame(() => {
      if (enabled) box.classList.add("mode-sight");
    });
    clearTimeout(modeTimer);
    modeTimer = window.setTimeout(() => {
      box.classList.remove("mode-sight");
      renderLockStatus();
    }, PUBLIC_CONFIG.reader.reticleBehavior.timers.modeMs);
    setCalloutText(status, prefs.sight === "cross" ? "CROSS SIGHT" : "DOT SIGHT");
  };
  addEventListener(
    "keydown",
    (event) => {
      // A handled CV shortcut already supplied its more specific mode feedback.
      if (!event.defaultPrevented) respond("keyboard");
    },
    { capture: true, passive: true },
  );
  addEventListener(
    "pointerdown",
    (e) => {
      if (tapToInspect || e.pointerType === "touch") return;
      if (!pressSession || e.pointerId === pressSession.pointerId) respond("hold");
    },
    {
      capture: true,
      passive: true,
    },
  );
  addEventListener(
    "pointerup",
    (e) => {
      if (tapToInspect || e.pointerType === "touch") return;
      if (!pressSession || e.pointerId === pressSession.pointerId) respond("click");
    },
    {
      capture: true,
      passive: true,
    },
  );
  document.addEventListener("selectionchange", () => {
    selecting = !getSelection()?.isCollapsed;
    if (selecting) respond("select");
  });
  addEventListener("airi:section-visibility", () => {
    if (pressedControl()?.closest("[hidden]")) releasePointerInteraction();
    if (lock.target?.closest("[hidden]")) {
      if (lock.pinned) releasePinnedTarget();
      else {
        lock.release();
      }
    }
    respond("reacquire");
    guides.invalidate();
    schedulePick();
    schedule();
  });
  addEventListener("pagehide", (event) => {
    if (event.persisted) coastAtLastPointer();
    else suspendPointerSurface();
    invalidateExploration();
    invalidateScrollHit();
  });
  renderControls();
  if (!enabled) {
    box.classList.add("cv-disabled");
    setCalloutText(status, "CV OFFLINE");
    return;
  }
  if (tapToInspect) return;

  // 不等第一次 mouseover：页面一出现就进入常驻空闲态。
  box.classList.add("on", "cv-entering");
  restartIdleVisual();
  respond("reacquire");
  visible = true;
  guides.track();
  visibilityTimer = window.setTimeout(() => {
    if (!enabled) return;
    box.classList.remove("cv-entering");
    schedulePick();
    delayIdle(80);
  }, PUBLIC_CONFIG.reader.reticleBehavior.timers.clickMs);
  schedule();
}
