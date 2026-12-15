import { isShortcutEditingTarget, consumePageShortcut } from "../../util";
import { activeReadingSurface } from "../reader-surface";
import { cancelReaderNavigation } from "../../reading/windows/section-folds";
import { scrollDocumentTo, documentScrollMaximum } from "../../reading/document-scroll";
import { readingExperienceAction, finishReadingExperienceAction } from "../../reading/reading-experience";

let navigateEdge: ((end: boolean) => void) | undefined;

export function navigateDocumentEdge(end: boolean): void {
  if (navigateEdge) navigateEdge(end);
  else scrollDocumentTo(end ? documentScrollMaximum() : 0);
}

/** A compositor Home/End animation can cross unloaded source windows before
 * their scroll callbacks run. Prepare the destination, then commit one native
 * jump. Any newer input supersedes that pending navigation. */
export function bindDocumentEdgeNavigation(
  signal: AbortSignal,
  prepare: (end: boolean, signal: AbortSignal) => Promise<void | number>,
): void {
  let pending: AbortController | undefined;
  const cancel = () => {
    pending?.abort();
    pending = undefined;
  };
  for (const type of ["wheel", "pointerdown", "touchstart", "pagehide", "airi:reader-surface"])
    addEventListener(type, cancel, { signal, capture: true, passive: true });
  const navigate = (end: boolean) => {
    cancel();
    if (activeReadingSurface() !== "document") return;
    cancelReaderNavigation();
    const current = new AbortController();
    pending = current;
    const observation = readingExperienceAction("document-edge-navigation", end ? "end" : "start");
    if (observation)
      current.signal.addEventListener("abort", () => observation.finish("cancelled"), { once: true });
    void prepare(end, current.signal)
      .then((destination) => {
        if (
          signal.aborted ||
          current.signal.aborted ||
          pending !== current ||
          activeReadingSurface() !== "document"
        ) {
          observation?.finish("cancelled");
          return;
        }
        scrollDocumentTo(destination ?? (end ? documentScrollMaximum() : 0));
        pending = undefined;
        finishReadingExperienceAction(observation, "ready");
      })
      .catch((error) => {
        observation?.finish(signal.aborted || current.signal.aborted ? "cancelled" : "failed");
        if (!signal.aborted && !current.signal.aborted) console.error("[reader edge navigation]", error);
        if (pending === current) pending = undefined;
      });
  };
  navigateEdge = navigate;
  signal.addEventListener(
    "abort",
    () => {
      cancel();
      if (navigateEdge === navigate) navigateEdge = undefined;
    },
    { once: true },
  );
  addEventListener(
    "keydown",
    (event) => {
      cancel();
      if (
        event.defaultPrevented ||
        event.shiftKey ||
        event.altKey ||
        !["Home", "End"].includes(event.key) ||
        activeReadingSurface() !== "document" ||
        isShortcutEditingTarget(event.target)
      )
        return;
      const target = event.target as Element | null;
      // Plain page-edge keys must cross the logical document too. A focused
      // widget keeps its own Home/End behavior; modified document shortcuts
      // retain the existing destination preparation from those controls.
      // Clicking prose often focuses its temporary keyboard stop. The shard
      // itself has no local Home/End behavior, unlike controls inside it.
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        target !== document.body &&
        target !== document.documentElement &&
        !target?.matches("[data-shard],main")
      )
        return;
      if (target?.closest?.('#pane-left,#pane-right,[role="dialog"],.monaco-editor,[role="textbox"]')) return;
      consumePageShortcut(event);
      navigate(event.key === "End");
    },
    { signal, capture: true },
  );
}
