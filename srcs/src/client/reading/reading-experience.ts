import { layoutParticipants, containingLayoutOwner, DSL_LAYOUT_SELECTOR } from "./layout/layout-participants";

type LayoutWait = {
  key: string;
  participant: string;
  figure?: string;
  shard?: string;
  deferred: boolean;
  top: number;
  bottom: number;
};
type ExperienceSample = {
  position: number;
  gaps: { from: number; to: number; top: number; bottom: number }[];
  layouts?: LayoutWait[];
  preparation: string | null;
};
type ExperienceEvent = Record<string, unknown> & { at: number; kind: string };
type ReadingActionObservation = { finish(status: string): void };
type ExperienceSampler = () => ExperienceSample | null;
type ActionObserver = {
  begin(name: string, target?: string): ReadingActionObservation;
  milestone(name: string, detail?: Record<string, unknown>, at?: number): void;
  setSample(sample: ExperienceSampler, signal?: AbortSignal): void;
};

/** Placeholders deliberately do not paint. Observe their layout space after
 * native content skipping and ancestor clipping, not visibility or opacity. */
export function visibleReadingPlaceholder(
  node: HTMLElement,
  viewport: { top: number; bottom: number; left: number; right: number },
) {
  if (!node.isConnected || !node.checkVisibility({ contentVisibilityAuto: true })) return;
  const rect = node.getBoundingClientRect();
  let top = Math.max(viewport.top, rect.top),
    bottom = Math.min(viewport.bottom, rect.bottom),
    left = Math.max(viewport.left, rect.left),
    right = Math.min(viewport.right, rect.right);
  for (
    let parent = node.parentElement;
    parent && bottom > top && right > left;
    parent = parent.parentElement
  ) {
    // The caller owns the outer viewport, including directional overscan.
    // Only inner source owners can further clip that requested layout range.
    if (
      parent === document.documentElement ||
      parent === document.body ||
      parent === document.scrollingElement
    )
      continue;
    const style = getComputedStyle(parent),
      paintClip = /(?:^|\s)(paint|strict|content)(?:\s|$)/.test(style.contain),
      clipX = paintClip || /^(hidden|clip|auto|scroll)$/.test(style.overflowX),
      clipY = paintClip || /^(hidden|clip|auto|scroll)$/.test(style.overflowY);
    if (!clipX && !clipY) continue;
    const clip = parent.getBoundingClientRect(),
      scaleX = parent.offsetWidth ? clip.width / parent.offsetWidth : 1,
      scaleY = parent.offsetHeight ? clip.height / parent.offsetHeight : 1;
    if (clipX) {
      const edge = clip.left + parent.clientLeft * scaleX;
      left = Math.max(left, edge);
      right = Math.min(right, edge + parent.clientWidth * scaleX);
    }
    if (clipY) {
      const edge = clip.top + parent.clientTop * scaleY;
      top = Math.max(top, edge);
      bottom = Math.min(bottom, edge + parent.clientHeight * scaleY);
    }
  }
  if (bottom > top && right > left) return { top, bottom };
}

/** Actual delivered source identities, shared by visible waits and DSL timing. */
export function readingLayoutIdentity(node: HTMLElement) {
  const shard = node.closest<HTMLElement>("[data-shard]");
  return {
    figure: node.dataset.logicalNode || node.id || undefined,
    shard: shard?.dataset.shard || shard?.id || undefined,
  };
}

/** Called only by opt-in sampling for roots in the current visible source band.
 * Deferred-but-visible SSR is still a reader wait. It is not an empty shard. */
export function visibleReadingLayouts(
  root: HTMLElement,
  viewport: { top: number; bottom: number; left: number; right: number },
): LayoutWait[] {
  const result: LayoutWait[] = [];
  const containing = containingLayoutOwner(root),
    nodes = [
      ...(containing ? [containing] : []),
      ...(root.matches(DSL_LAYOUT_SELECTOR) ? [root] : []),
      ...root.querySelectorAll<HTMLElement>(DSL_LAYOUT_SELECTOR),
    ];
  for (const [index, node] of nodes.entries()) {
    const participant = layoutParticipants.find(({ selector }) => node.matches(selector));
    if (
      !participant ||
      node.dataset.visualLayoutFailed === "true" ||
      node.classList.contains("has-runtime-error") ||
      (node.matches(participant.ready) && !node.dataset.dslLayoutPending && !node.dataset.visualLayoutPending)
    )
      continue;
    const visible = visibleReadingPlaceholder(node, viewport);
    if (!visible) continue;
    const identity = readingLayoutIdentity(node);
    result.push({
      key: `${participant.kind}/${identity.figure ?? identity.shard ?? root.id}/${index}`,
      participant: participant.kind,
      ...identity,
      deferred: node.dataset.visualLayoutDeferred === "true",
      ...visible,
    });
  }
  return result;
}

export function readingExperienceMilestone(
  name: string,
  detail?: Record<string, unknown>,
  at?: number,
): void {
  (window as Window & { __airiReadingExperience?: ActionObserver }).__airiReadingExperience?.milestone(
    name,
    detail,
    at,
  );
}

/** Optional across the reader and lazily loaded code runtime: one observation
 * owner, with no second singleton in a separately delivered script. */
export function readingExperienceAction(name: string, target?: string): ReadingActionObservation | undefined {
  return (window as Window & { __airiReadingExperience?: ActionObserver }).__airiReadingExperience?.begin(
    name,
    target,
  );
}

/** A ready UI action completes after its committed target has had a paint
 * opportunity. Keep observation asynchronous so it never holds the UI open. */
export function finishReadingExperienceAction(
  observation: ReadingActionObservation | undefined,
  status: string,
): void {
  if (!observation) return;
  if (status !== "ready") {
    observation.finish(status);
    return;
  }
  requestAnimationFrame(() => requestAnimationFrame(() => observation.finish(status)));
}
type LongFrame = PerformanceEntry & {
  renderStart: number;
  styleAndLayoutStart: number;
  blockingDuration: number;
  scripts: (PerformanceEntry & {
    invoker: string;
    sourceURL: string;
    sourceFunctionName: string;
    sourceCharPosition: number;
    forcedStyleAndLayoutDuration: number;
  })[];
};

/** Opt-in live observation, not an acceptance threshold or a performance recording.
 * Inspect the reader's actual visible placeholders, not invalidated cache coverage.
 * RAF bounds when the main thread could present a change; it does not prove paint. */
export function observeReadingExperience(options: { signal?: AbortSignal; sample: ExperienceSampler }) {
  const existing = (window as Window & { __airiReadingExperience?: ActionObserver }).__airiReadingExperience;
  if (existing) {
    existing.setSample(options.sample, options.signal);
    return;
  }
  let currentSample = options.sample;
  const events: ExperienceEvent[] = [];
  const actions = new Set<number>();
  const layoutWaits = new Map<string, { since: number; position: number; owner: LayoutWait }>();
  let lastWheel: { event: WheelEvent; target: string } | undefined;
  let lastScroll: { target: string; top: number; left: number } | undefined;
  const targetName = (element: Element) =>
    `${element.localName}${element.id ? `#${element.id}` : ""}${Array.from(element.classList, (name) => `.${name}`).join("")}`.slice(
      0,
      160,
    );
  let nextAction = 0;
  let frame = 0,
    activeUntil = 0,
    previousFrame = 0,
    firstInput: number | undefined,
    inputCount = 0,
    wheelY = 0,
    bucketStart = 0,
    frames = 0,
    maxFrameMs = 0,
    maxInputToFrameMs = 0,
    gap: { since: number; position: number; maxHeight: number } | undefined;
  const emit = (kind: string, at: number, detail: Record<string, unknown>) => {
    const event = { at, kind, ...detail };
    events.push(event);
    if (events.length > 128) {
      // Keep the few opening milestones on the same bounded timeline as
      // later input. A slow first map must not erase when body/outline became
      // visible merely because continuous scrolling produced more frames.
      const recent = events.findIndex((entry) => entry.kind !== "milestone");
      events.splice(Math.max(0, recent), 1);
    }
    console.debug("[reader experience]", JSON.stringify(event));
  };
  const finishBucket = (at: number, sample: ExperienceSample | null) => {
    if (!frames) return;
    emit("frames", at, {
      from: bucketStart,
      frames,
      inputs: inputCount,
      wheelY,
      lastWheel: lastWheel && {
        at: lastWheel.event.timeStamp,
        target: lastWheel.target,
        deltaY: lastWheel.event.deltaY,
        // Read after dispatch, once component handlers have made their decision.
        defaultPrevented: lastWheel.event.defaultPrevented,
      },
      lastScroll,
      maxFrameMs,
      maxInputToFrameMs,
      position: sample?.position,
      preparation: sample?.preparation,
      gaps: sample?.gaps,
      layouts: sample?.layouts,
      gapMs: gap ? at - gap.since : 0,
      layoutWaitMs: [...layoutWaits.values()].reduce((max, wait) => Math.max(max, at - wait.since), 0),
    });
    frames = inputCount = wheelY = maxFrameMs = maxInputToFrameMs = 0;
    lastWheel = lastScroll = undefined;
    bucketStart = at;
  };
  let bodyUncovered = false,
    outlineVisible = false,
    openingFramePending = false;
  let pendingOutline: HTMLElement | undefined;
  const observeOpening = () => {
    if (
      openingFramePending ||
      (bodyUncovered && (!pendingOutline || outlineVisible)) ||
      document.visibilityState !== "visible" ||
      !document.documentElement.classList.contains("boot-ready")
    )
      return;
    const loader = document.getElementById("boot-screen"),
      style = loader && getComputedStyle(loader);
    if (style && style.visibility !== "hidden" && Number(style.opacity) > 0) return;
    // Boot readiness releases input before its cover finishes fading. Observe
    // the first presentation opportunity with that cover actually gone; rows
    // mounted behind it are prepared, not yet visible to the reader.
    openingFramePending = true;
    setTimeout(() => {
      openingFramePending = false;
      if (document.visibilityState !== "visible" || options.signal?.aborted) return;
      if (!bodyUncovered) {
        bodyUncovered = true;
        emit("milestone", performance.now(), { name: "body-first-uncovered" });
      }
      const root = pendingOutline,
        nav = root?.closest<HTMLElement>("[data-reader-outline]");
      if (!root || !nav?.isConnected || nav.closest("[inert]")) return;
      const bounds = nav.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const visible = Array.from(root.querySelectorAll<HTMLElement>("[data-section-id]")).filter((item) => {
        const row = item.getBoundingClientRect();
        return row.height > 0 && row.bottom > bounds.top && row.top < bounds.bottom;
      });
      if (!visible.length) return;
      outlineVisible = true;
      pendingOutline = undefined;
      emit("milestone", performance.now(), { name: "outline-first-visible", rows: visible.length });
    }, 0);
  };
  const tick = () => {
    frame = 0;
    const at = performance.now(),
      sample = document.visibilityState === "visible" ? currentSample() : null;
    observeOpening();
    if (!bucketStart) bucketStart = at;
    if (previousFrame) maxFrameMs = Math.max(maxFrameMs, at - previousFrame);
    previousFrame = at;
    if (firstInput !== undefined) {
      maxInputToFrameMs = Math.max(maxInputToFrameMs, at - firstInput);
      firstInput = undefined;
    }
    frames++;
    if (sample?.gaps.length) {
      // Native clipped regions may overlap. The same vertical pixels belong
      // to one visible blank interval, even when several owners report them.
      let height = 0,
        end = 0;
      for (const item of [...sample.gaps].sort((a, b) => a.top - b.top)) {
        const top = Math.max(0, item.top),
          bottom = Math.min(innerHeight, item.bottom);
        height += Math.max(0, bottom - Math.max(top, end));
        end = Math.max(end, bottom);
      }
      if (!gap) {
        gap = { since: at, position: sample.position, maxHeight: height };
        emit("gap-visible", at, sample);
      } else gap.maxHeight = Math.max(gap.maxHeight, height);
    } else if (gap) {
      emit("gap-ended", at, {
        since: gap.since,
        durationMs: at - gap.since,
        fromPosition: gap.position,
        position: sample?.position,
        maxHeight: gap.maxHeight,
        reason: sample ? "no-visible-placeholder" : "surface-hidden",
      });
      gap = undefined;
    }
    const currentLayouts = new Map(sample?.layouts?.map((owner) => [owner.key, owner]));
    for (const [key, wait] of layoutWaits)
      if (!currentLayouts.has(key)) {
        emit("layout-wait-ended", at, {
          ...wait.owner,
          since: wait.since,
          durationMs: at - wait.since,
          fromPosition: wait.position,
          position: sample?.position,
          reason: sample ? "no-visible-unready-owner" : "surface-hidden",
        });
        layoutWaits.delete(key);
      }
    for (const [key, owner] of currentLayouts) {
      const wait = layoutWaits.get(key);
      if (wait) wait.owner = owner;
      else {
        layoutWaits.set(key, { since: at, position: sample!.position, owner });
        emit("layout-wait-visible", at, { ...owner, position: sample!.position });
      }
    }
    const continuing =
      document.visibilityState === "visible" &&
      (actions.size > 0 || (sample !== null && (at < activeUntil || !!gap || layoutWaits.size > 0)));
    // Aggregation cadence only; every active animation frame is observed.
    if (at - bucketStart >= 500 || !continuing) finishBucket(at, sample);
    if (continuing) frame = requestAnimationFrame(tick);
    else previousFrame = bucketStart = 0;
  };
  const wake = (event?: Event) => {
    if (event?.type === "scroll" && event.target instanceof Element)
      lastScroll = {
        target: targetName(event.target),
        top: event.target.scrollTop,
        left: event.target.scrollLeft,
      };
    activeUntil = performance.now() + 500;
    if (!frame && !options.signal?.aborted) frame = requestAnimationFrame(tick);
  };
  const input = (event: Event) => {
    if (event instanceof PointerEvent && event.type === "pointermove" && !event.buttons) return;
    if (firstInput === undefined) firstInput = event.timeStamp;
    inputCount++;
    if (event instanceof WheelEvent) {
      wheelY += event.deltaY;
      const target = event.composedPath().find((item): item is Element => item instanceof Element);
      lastWheel = { event, target: target ? targetName(target) : "document" };
    }
    wake();
  };
  for (const type of ["wheel", "keydown", "pointerdown", "pointermove", "touchmove"])
    addEventListener(type, input, { capture: true, passive: true, signal: options.signal });
  for (const type of [
    "scroll",
    "resize",
    "airi:reader-ready",
    "airi:reader-layout",
    "airi:content-materialized",
    "airi:reading-prepared",
    "airi:presentation-commit",
    "airi:context-visibility",
  ])
    addEventListener(type, wake, { capture: true, passive: true, signal: options.signal });
  document.addEventListener("visibilitychange", wake, { signal: options.signal });
  const begin = (name: string, target?: string): ReadingActionObservation => {
    const id = ++nextAction,
      since = performance.now();
    actions.add(id);
    emit("action-start", since, { id, name, target });
    wake();
    return {
      finish(status) {
        if (!actions.delete(id)) return;
        emit("action-end", performance.now(), {
          id,
          name,
          target,
          since,
          durationMs: performance.now() - since,
          status,
        });
        wake();
      },
    };
  };
  const navigations = new Map<number, ReadingActionObservation>();
  addEventListener(
    "airi:outline-window",
    (event) => {
      if (outlineVisible) return;
      pendingOutline = (event as CustomEvent<{ root: HTMLElement }>).detail.root;
      wake();
    },
    { signal: options.signal },
  );
  addEventListener(
    "airi:reader-navigation",
    (event) => {
      const { active, revision, id, status } = (event as CustomEvent).detail;
      if (active) navigations.set(revision, begin("document-navigation", id));
      else {
        navigations.get(revision)?.finish(status);
        navigations.delete(revision);
      }
    },
    { signal: options.signal },
  );
  // Browser attribution complements the frame clock without recording a trace.
  // Its built-in long-frame classification is not an application pass/fail limit.
  const longFrames = PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")
    ? new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as LongFrame;
          emit("long-frame", entry.startTime, {
            durationMs: entry.duration,
            blockingMs: entry.blockingDuration,
            renderStart: entry.renderStart,
            styleAndLayoutStart: entry.styleAndLayoutStart,
            scripts: entry.scripts.map((script) => ({
              at: script.startTime,
              durationMs: script.duration,
              invoker: script.invoker,
              source: script.sourceURL,
              function: script.sourceFunctionName,
              offset: script.sourceCharPosition,
              forcedLayoutMs: script.forcedStyleAndLayoutDuration,
            })),
          });
        }
      })
    : undefined;
  longFrames?.observe({ type: "long-animation-frame" });
  const api = {
    begin,
    milestone(name: string, detail: Record<string, unknown> = {}, at = performance.now()) {
      emit("milestone", at, { name, ...detail });
      wake();
    },
    setSample(sample: ExperienceSampler, signal?: AbortSignal) {
      currentSample = sample;
      signal?.addEventListener(
        "abort",
        () => {
          if (currentSample === sample) currentSample = () => null;
        },
        { once: true },
      );
      wake();
    },
    read: () => ({
      at: performance.now(),
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      events: events.slice(),
      current: currentSample(),
      gapSince: gap?.since,
      layoutWaits: [...layoutWaits.values()],
    }),
    clear: () => events.splice(0),
  };
  const debugWindow = window as Window & { __airiReadingExperience?: typeof api };
  debugWindow.__airiReadingExperience = api;
  options.signal?.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(frame);
      longFrames?.disconnect();
      if (debugWindow.__airiReadingExperience === api) delete debugWindow.__airiReadingExperience;
    },
    { once: true },
  );
}
