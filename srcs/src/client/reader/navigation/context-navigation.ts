import {
  materializeReadingTarget,
  navigateToReadingTarget,
  preserveReadingPosition,
  setReadingDisclosure,
  readingDisclosureReturn,
} from "../../reading/windows/section-folds";
import { readerGeometry, notifyReaderLayout } from "../../reading/layout/reader-geometry";
import { setPresent } from "../presence";
import { isMountedFoldToggle } from "../../reading/windows/shard-fold-state";
import { createViewportIndex } from "../../virtual/viewport-index";
import { activeReadingSurface } from "../reader-surface";
import { contextOutlineLayout } from "../outline/context-outline-layout";
import { scrollDocumentBy } from "../../reading/document-scroll";
import {
  createContextOutline,
  decorateContextStages,
  type ContextOutlineState,
} from "../outline/context-outline";

const initializedRoots = new WeakSet<HTMLElement>();
/** Code and chapter adapters supply content; this controller owns their complete interaction. */
export function initContextNavigation(root: HTMLElement): void {
  if (initializedRoots.has(root)) return;
  initializedRoots.add(root);
  contextOutlineLayout();
  type ContextRecord = {
    body: HTMLElement;
    owner: HTMLElement;
    phases: { element: HTMLElement; index: number }[];
    nav: HTMLElement;
    indicator?: HTMLElement;
    source: boolean;
    buttons: HTMLButtonElement[];
    initialized: boolean;
    indicatorStyle: string;
    outlineData: string | undefined;
    phaseIds: string[];
    outline?: ReturnType<typeof createContextOutline>;
  };
  const records = new Map<HTMLElement, ContextRecord>();
  const outlineStates = new Map<string, ContextOutlineState>();
  // Closed chapter Context shells stay resident in very large documents.
  // Observing every hidden toolbar/phase still makes the browser walk their
  // ancestor chains on each scroll. Only expanded, nearby bodies need them.
  const bodies: HTMLElement[] = [];
  const byOwner = new Map<HTMLElement, Set<ContextRecord>>();
  const viewport = createViewportIndex(bodies);
  const observed = new Set<ContextRecord>();
  const pending = new Set<ContextRecord>(),
    visible = new Set<ContextRecord>();
  const byNav = new WeakMap<Element, ContextRecord>(),
    lifetime = new AbortController();

  let frame = 0;
  const controlsOf = (body: HTMLElement) =>
    [
      ...((
        body.closest(".section-head") ?? body.closest(".context-host")
      )?.querySelectorAll<HTMLButtonElement>("[data-context-collapse]") ?? []),
    ].filter((control) => control.getAttribute("aria-controls") === body.id);
  const update = (record: ContextRecord) => {
    if (!record.body.isConnected || record.body.hidden) return;
    const geometry = readerGeometry();
    const component = record.body.parentElement!;
    const stickyTop = `${geometry.top}px`;
    if (component.style.getPropertyValue("--context-sticky-top") !== stickyTop)
      component.style.setProperty("--context-sticky-top", stickyTop);
    const rect = record.nav.getBoundingClientRect();
    record.outline?.update();
    if (record.source) return;
    if (rect.bottom < 0 || rect.top > innerHeight) return;
    const toolbar = record.nav.closest<HTMLElement>(".ctx-toolbar");
    const line = Math.max(geometry.top, (toolbar ?? record.nav).getBoundingClientRect().bottom) + 14;
    let at = record.phases[0]?.index ?? 0;
    record.phases.forEach(({ element, index }) => {
      if (element.getBoundingClientRect().top <= line) at = index;
    });
    record.buttons.forEach((button, index) => {
      if (index === at) {
        if (button.getAttribute("aria-current") !== "step") button.setAttribute("aria-current", "step");
      } else button.removeAttribute("aria-current");
    });
    const button = record.buttons[at];
    if (!button || !record.indicator) return;
    const key = button.dataset.contextPhase;
    const indicatorStyle = `left:${button.offsetLeft}px;top:${button.offsetTop}px;width:${button.offsetWidth}px;height:${button.offsetHeight}px;--ctx-tone:var(--ctx-stage-${key})`;
    if (record.indicatorStyle !== indicatorStyle) {
      record.indicator.style.cssText = indicatorStyle;
      record.indicatorStyle = indicatorStyle;
    }
    record.nav.toggleAttribute("data-stage-ready", record.initialized);
    record.initialized = true;
  };
  const schedule = (record: ContextRecord) => {
    pending.add(record);
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        pending.forEach(update);
        pending.clear();
      });
  };
  const visibility = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const record = byNav.get(entry.target);
      if (!record || !observed.has(record)) continue;
      if (entry.isIntersecting) {
        visible.add(record);
        schedule(record);
      } else visible.delete(record);
    }
  });
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const body = entry.target.closest<HTMLElement>("[data-context-body]");
        const record = body && records.get(body);
        if (record && observed.has(record)) schedule(record);
      }
    },
    { rootMargin: "-10% 0px -60% 0px" },
  );
  const resize = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const record = byNav.get(entry.target);
      if (record && observed.has(record)) schedule(record);
    }
  });
  // Crossing the observed band is not a reason to throw the outline away:
  // rebuilding it on the way back resets the active row and scroll offset the
  // reader was watching. Keep it while the body stays open and nearby, and
  // release it once the reader has moved well past.
  const nearby = (record: ContextRecord) => {
    const rect = record.body.getBoundingClientRect();
    return rect.bottom > -innerHeight * 3 && rect.top < innerHeight * 4;
  };
  const releaseOutline = (record: ContextRecord) => {
    record.outline?.dispose();
    record.outline = undefined;
  };
  const unobserve = (record: ContextRecord) => {
    if (record.body.hidden || !record.body.isConnected || !nearby(record)) releaseOutline(record);
    record.phases.forEach(({ element }) => observer.unobserve(element));
    resize.unobserve(record.nav);
    visibility.unobserve(record.nav);
    observed.delete(record);
    pending.delete(record);
    visible.delete(record);
  };
  let viewportFrame = 0;
  const refreshViewport = () => {
    viewportFrame = 0;
    const next = new Set<ContextRecord>();
    if (activeReadingSurface() === "document")
      for (const { element } of viewport.range(-innerHeight, innerHeight * 2))
        for (const record of byOwner.get(element) ?? []) {
          if (viewport.isHidden(record.body)) continue;
          // Nested code Contexts can sit inside a chapter Context. Index only
          // their disjoint outer bodies, then keep a nearby nested window;
          // binary searching overlapping intervals could miss a sticky parent.
          if (record.body !== element) {
            const rect = record.body.getBoundingClientRect();
            if (rect.bottom < -innerHeight || rect.top > innerHeight * 2) continue;
          }
          next.add(record);
        }
    for (const record of observed) if (!next.has(record)) unobserve(record);
    for (const record of records.values())
      if (record.outline && !observed.has(record) && (record.body.hidden || !nearby(record)))
        releaseOutline(record);
    for (const record of next)
      if (!observed.has(record)) {
        observed.add(record);
        decorateContextStages(record.buttons);
        if (!record.outline && record.body.closest(".context-host .ctx-context")) {
          let state = outlineStates.get(record.body.id);
          if (!state) outlineStates.set(record.body.id, (state = { folds: new Map() }));
          record.outline = createContextOutline(record.body, record.buttons, state);
        }
        record.phases.forEach(({ element }) => observer.observe(element));
        visibility.observe(record.nav);
        resize.observe(record.nav);
        schedule(record);
      } else if (visible.has(record)) schedule(record);
  };
  const queueViewport = () => {
    if (!viewportFrame) viewportFrame = requestAnimationFrame(refreshViewport);
  };
  const invalidateViewport = () => {
    viewport.invalidate(true);
    queueViewport();
  };
  const release = (record: ContextRecord) => {
    unobserve(record);
    record.outline?.dispose();
    records.delete(record.body);
    const group = byOwner.get(record.owner);
    group?.delete(record);
    if (!group?.size) {
      byOwner.delete(record.owner);
      const index = bodies.indexOf(record.owner);
      if (index >= 0) bodies.splice(index, 1);
    }
  };
  const mount = (scope: HTMLElement) => {
    const components = new Set(scope.querySelectorAll<HTMLElement>(".ctx-context"));
    const parent = scope.closest<HTMLElement>(".ctx-context");
    if (parent) components.add(parent);
    for (const component of components) {
      const body = component.querySelector<HTMLElement>("[data-context-body]");
      const source = !!component.closest(".context-host");
      const stageNav = component.querySelector<HTMLElement>(".ctx-stage-nav");
      const nav = source ? body : stageNav;
      if (!body || !nav) continue;
      const buttons = [...(stageNav?.querySelectorAll<HTMLButtonElement>("[data-context-stage]") ?? [])];
      // Old admitted pages keep their native child addresses until recompiled.
      // Hide the obsolete source toolbar; the Context outline owns navigation.
      if (source && stageNav?.parentElement) stageNav.parentElement.hidden = true;
      const previous = records.get(body);
      const targets: string[] =
        previous && previous.outlineData === body.dataset.contextOutline && body.dataset.contextOutline
          ? previous.phaseIds
          : body.dataset.contextOutline
            ? JSON.parse(body.dataset.contextOutline).map((entry: { id: string }) => entry.id)
            : buttons.map((button) => button.dataset.contextStage!);
      // The reader mounts only nearby phases. Buttons retain every authored
      // target and use the same navigation service for an absent destination.
      const mounted = targets.flatMap((id, index) => {
        const element = document.getElementById(id);
        return element && body.contains(element) ? [{ element, index }] : [];
      });
      if (previous && previous.outlineData === body.dataset.contextOutline && previous.nav === nav) {
        previous.outline?.invalidate();
        if (observed.has(previous)) schedule(previous);
        if (
          previous.phases.length === mounted.length &&
          previous.phases.every(
            (phase, index) =>
              phase.element === mounted[index].element && phase.index === mounted[index].index,
          )
        )
          continue;
        // Individual phase shards can come and go while the Context shell is
        // still on screen. Keep its outline and scroll position alive.
        if (observed.has(previous)) previous.phases.forEach(({ element }) => observer.unobserve(element));
        previous.phases = mounted;
        if (observed.has(previous)) {
          mounted.forEach(({ element }) => observer.observe(element));
        }
        continue;
      }
      if (previous) release(previous);
      const indicator = stageNav?.querySelector<HTMLElement>(".ctx-stage-indicator") ?? undefined;
      if (!source && !indicator) continue;
      let owner = body;
      for (
        let parent = body.parentElement?.closest<HTMLElement>("[data-context-body]");
        parent && root.contains(parent);
        parent = parent.parentElement?.closest<HTMLElement>("[data-context-body]")
      )
        owner = parent;
      const record: ContextRecord = {
        body,
        owner,
        phases: mounted,
        nav,
        indicator,
        source,
        buttons,
        initialized: false,
        indicatorStyle: "",
        outlineData: body.dataset.contextOutline,
        phaseIds: targets,
      };
      records.set(body, record);
      byNav.set(nav, record);
      let group = byOwner.get(owner);
      if (!group) {
        byOwner.set(owner, (group = new Set()));
        bodies.push(owner);
      }
      group.add(record);
    }
    // New shard bodies can precede previously registered chapter shells.
    bodies.sort((a, b) =>
      a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    invalidateViewport();
  };
  root.addEventListener(
    "click",
    async (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest<HTMLButtonElement>("[data-context-collapse],[data-context-stage]");
      const controlled = button?.getAttribute("aria-controls");
      const top = button?.getBoundingClientRect().top ?? 0;
      const keepEntry = event.isTrusted && button?.classList.contains("ctx-entry");
      let component =
        button?.closest<HTMLElement>(".ctx-context") ??
        (controlled ? document.getElementById(controlled)?.closest<HTMLElement>(".ctx-context") : null);
      // Resolving an evicted body also opens its reading path. Preserve the
      // click's intent before that navigation changes the disclosure state.
      const requestedOpening =
        button && !component && controlled && !button.dataset.contextStage
          ? button.getAttribute("aria-expanded") !== "true"
          : undefined;
      let disclosure: ReturnType<typeof setReadingDisclosure>;
      if (button && !component && controlled) {
        // The compiled disclosure address already identifies its missing body.
        // Opening it as a navigation target first would prepare/commit one
        // window, then run the same disclosure as a second transaction.
        disclosure =
          requestedOpening === undefined ? undefined : setReadingDisclosure(controlled, requestedOpening);
        let target: HTMLElement | null;
        try {
          target = await (disclosure ?? materializeReadingTarget(controlled));
        } catch (error) {
          if ((error as Error)?.name !== "AbortError") console.error("[context disclosure]", error);
          return;
        }
        if (lifetime.signal.aborted) return;
        if (!target && disclosure && requestedOpening && keepEntry) {
          void navigateToReadingTarget(controlled, { intent: "restore", signal: lifetime.signal });
          return;
        }
        component = target?.closest<HTMLElement>(".ctx-context");
      }
      if (!button || !component || !root.contains(component)) return;
      let body = component.querySelector<HTMLElement>("[data-context-body]");
      if (!body) return;
      if (button.dataset.contextStage) {
        // Its shell may be inside an evicted shard. The reader's existing
        // navigation service resolves the compiled owner before focusing it.
        void navigateToReadingTarget(button.dataset.contextStage, { focus: true });
        return;
      }
      let block = component.closest<HTMLDetailsElement>("details.reader-block");
      const opening = requestedOpening ?? (Boolean(block && !block.open) || body.hidden),
        returning = !opening && button.hasAttribute("data-context-return"),
        entry = controlsOf(body).find((control) => control.classList.contains("ctx-entry")),
        requestedBody = body;
      let returnDestination: string | HTMLElement | undefined = component.dataset.contextReturnId ?? entry;
      const finish = (body: HTMLElement) => {
        dispatchEvent(new CustomEvent("airi:context-visibility", { detail: { body, expanded: opening } }));
        notifyReaderLayout("context-fold");
        if (returning && returnDestination && !lifetime.signal.aborted)
          void navigateToReadingTarget(returnDestination, { focus: true });
      };
      const focusEntry = () => {
        if (!opening && requestedBody.contains(document.activeElement)) entry?.focus({ preventScroll: true });
      };
      if (!returning) focusEntry();
      const prepareReturn = returning
        ? async (signal: AbortSignal) => {
            const logicalId = await readingDisclosureReturn(requestedBody.id, signal);
            signal.throwIfAborted();
            returnDestination = logicalId ?? returnDestination;
            focusEntry();
          }
        : undefined;
      const prepared = disclosure ?? setReadingDisclosure(body, opening, prepareReturn);
      if (prepared) {
        const bodyId = body.id;
        let nextBody: HTMLElement | null;
        try {
          nextBody = await prepared;
        } catch (error) {
          if ((error as Error)?.name !== "AbortError") console.error("[context disclosure]", error);
          return;
        }
        // A successful close can retire the body entirely. Its external
        // source toolbar still needs the committed state and return action.
        for (const control of root.querySelectorAll<HTMLButtonElement>(
          `[data-context-collapse][aria-controls="${CSS.escape(bodyId)}"]`,
        ))
          control.setAttribute("aria-expanded", String(opening));
        if (!nextBody?.isConnected) {
          if (!opening) finish(body);
          else if (keepEntry)
            void navigateToReadingTarget(bodyId, { intent: "restore", signal: lifetime.signal });
          return;
        }
        body = nextBody;
        component = body.closest<HTMLElement>(".ctx-context");
        if (!component) return;
        block = component.closest<HTMLDetailsElement>("details.reader-block");
      }
      component.style.setProperty("--context-sticky-top", `${readerGeometry().top}px`);
      const controls = controlsOf(body);
      if (!opening && body.contains(document.activeElement)) entry?.focus({ preventScroll: true });
      controls.forEach((control) => control.setAttribute("aria-expanded", String(opening)));
      const apply = () => {
        if (opening) {
          if (block) block.open = true;
          setPresent(body, true, { from: "none" });
        } else if (!prepared) body.hidden = true;
        finish(body);
      };
      const liveEntry = controls.find((control) => control.classList.contains("ctx-entry"));
      if (opening && keepEntry && liveEntry) {
        // The first visible source line moves below the new body. Keep the
        // clicked header in place while the Context's shards settle.
        preserveReadingPosition(apply, undefined, { element: liveEntry, top });
      } else {
        apply();
        if (!prepared && !returning && button.isConnected)
          scrollDocumentBy(button.getBoundingClientRect().top - top);
      }
    },
    { signal: lifetime.signal },
  );
  root.addEventListener(
    "click",
    (event: MouseEvent) => {
      const origin = event.target instanceof Element ? event.target : null;
      const summary = origin?.closest<HTMLElement>("summary.ctx-card-summary,summary.ctx-phase-head");
      const card = summary?.parentElement;
      if (
        event.defaultPrevented ||
        !(card instanceof HTMLDetailsElement) ||
        !summary?.closest(".ctx-context") ||
        origin?.closest("a[href],button,input,select,textarea")
      )
        return;
      const prepared = setReadingDisclosure(card, !card.open);
      if (!prepared) return;
      event.preventDefault();
      void prepared.catch((error) => {
        if (error?.name !== "AbortError") console.error("[context disclosure]", error);
      });
    },
    { signal: lifetime.signal },
  );
  root.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const summary =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("summary.ctx-card-summary,summary.ctx-phase-head")
          : null;
      if (!summary || event.target !== summary || !summary.closest(".ctx-context")) return;
      const card = summary.parentElement;
      if (!(card instanceof HTMLDetailsElement)) return;
      event.preventDefault();
      const prepared = setReadingDisclosure(card, !card.open);
      if (prepared) {
        void prepared.catch((error) => {
          if (error?.name !== "AbortError") console.error("[context disclosure]", error);
        });
        return;
      }
      card.open = !card.open;
    },
    { signal: lifetime.signal },
  );
  mount(root);
  root.addEventListener(
    "airi:content-materialized",
    (event) => {
      const scope = (event as CustomEvent).detail.root;
      if (scope) mount(scope);
    },
    { signal: lifetime.signal },
  );
  root.addEventListener(
    "airi:content-evicting",
    (event) => {
      const scope = (event as CustomEvent).detail.root as HTMLElement;
      for (const record of records.values()) {
        if (scope?.contains(record.body)) {
          release(record);
          continue;
        }
        if (scope && record.body.contains(scope)) {
          record.outline?.invalidate();
          if (observed.has(record)) schedule(record);
        }
        const evicted = record.phases.filter(({ element }) => scope?.contains(element));
        if (!evicted.length) continue;
        evicted.forEach(({ element }) => observer.unobserve(element));
        record.phases = record.phases.filter(({ element }) => !scope?.contains(element));
      }
      invalidateViewport();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "scroll",
    () => {
      queueViewport();
      visible.forEach(schedule);
    },
    { passive: true, signal: lifetime.signal },
  );
  for (const event of [
    "airi:reader-layout",
    "airi:context-visibility",
    "airi:section-visibility",
    "airi:reader-surface",
    "resize",
  ])
    addEventListener(event, invalidateViewport, { signal: lifetime.signal });
  root.addEventListener(
    "toggle",
    (event) => {
      if (!isMountedFoldToggle(event)) invalidateViewport();
    },
    { capture: true, signal: lifetime.signal },
  );
  addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    lifetime.abort();
    observer.disconnect();
    resize.disconnect();
    visibility.disconnect();
    cancelAnimationFrame(frame);
    cancelAnimationFrame(viewportFrame);
    pending.clear();
    visible.clear();
    records.forEach((record) => record.outline?.dispose());
    records.clear();
    outlineStates.clear();
    byOwner.clear();
    bodies.length = 0;
    observed.clear();
  });
}
