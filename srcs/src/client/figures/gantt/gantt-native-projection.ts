import { figureTicks, figureTimeTick } from "../../../shared/figures/figure-time.mjs";
import type { GanttPresentation } from "./gantt-native-state";

export function projectGanttPresentation(figure: HTMLElement, state: GanttPresentation): void {
  figure.classList.toggle("gn-show-dependencies", state.dependencies);
}

/** Ruler labels are derived chrome. Measurement and live placement project
 * the same scalar time window before consuming native text metrics. */
export function projectGanttMember(member: HTMLElement, figure: HTMLElement, state: GanttPresentation): void {
  // Record measurement owns a separate figure in the native sandbox. Its
  // task identities must expand exactly as they will in the visible figure.
  projectGanttPresentation(member.closest<HTMLElement>("[data-diagram]")!, state);
  if (member.dataset.dgTimingKind !== "tick") return;
  const min = state.from ?? Number(figure.dataset.gnMin),
    max = state.to ?? Number(figure.dataset.gnMax),
    time = figureTicks(min, max, figure.dataset.gnUnit)[Number(member.dataset.dgTimingOrdinal)],
    caption = member.querySelector(":scope > span");
  if (caption) caption.textContent = time === undefined ? "" : figureTimeTick(time, figure.dataset.gnUnit);
}
