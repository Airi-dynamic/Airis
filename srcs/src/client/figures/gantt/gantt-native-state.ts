import { logicalNodeAddress } from "../../../shared/logical/logical-document.mjs";
import { prepareIndexValue } from "../../../shared/search/index-tree.mjs";
import { withLogicalStateIndex } from "../../logical/state/logical-state-store";
import type { LogicalAddressIndex } from "../../logical/logical-addresses";

export type GanttPresentation = {
  version: 1;
  kind: "gantt-presentation";
  from?: number;
  to?: number;
  dependencies: boolean;
  closed: LogicalAddressIndex["root"] | null;
  cursor?: number;
  selected?: string;
};
export const ganttPresentationAddress = (figure: string) => logicalNodeAddress("gantt-presentation", figure);
export const defaultGanttPresentation = (): GanttPresentation => ({
  version: 1,
  kind: "gantt-presentation",
  dependencies: false,
  closed: null,
});
export function readGanttPresentation(value: unknown): GanttPresentation {
  const state = value as GanttPresentation | undefined;
  return state?.version === 1 &&
    state.kind === "gantt-presentation" &&
    typeof state.dependencies === "boolean" &&
    (state.from === undefined || Number.isFinite(state.from)) &&
    (state.to === undefined || Number.isFinite(state.to)) &&
    ((state.from === undefined && state.to === undefined) ||
      (state.from !== undefined && state.to !== undefined && state.from < state.to))
    ? state
    : defaultGanttPresentation();
}
const trackAddress = (id: string) => logicalNodeAddress("gantt-track-closed", id);
export const ganttTrackClosed = (
  state: GanttPresentation,
  id: string,
  signal: AbortSignal,
): Promise<boolean> =>
  withLogicalStateIndex(signal, async (tree) =>
    Boolean((await tree.getMany(state.closed, [trackAddress(id)])).get(trackAddress(id))),
  );
export async function toggleGanttTrack(
  state: GanttPresentation,
  id: string,
  signal: AbortSignal,
): Promise<GanttPresentation> {
  return withLogicalStateIndex(signal, async (tree) => {
    const key = trackAddress(id),
      closed = (await tree.getMany(state.closed, [key])).get(key),
      next = await tree.apply(state.closed, [closed ? [key] : [key, prepareIndexValue(true)]]);
    return { ...state, closed: next.root };
  });
}
export async function openGanttTrack(
  state: GanttPresentation,
  id: string,
  signal: AbortSignal,
): Promise<GanttPresentation> {
  return withLogicalStateIndex(signal, async (tree) => ({
    ...state,
    closed: (await tree.apply(state.closed, [[trackAddress(id)]])).root,
  }));
}
