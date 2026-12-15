import type { LogicalReadingPoint } from "../../reading/windows/reading-point";

export type LogicalSelectionSnapshot = {
  kind: "logical";
  version: 1;
  root: string;
  start: LogicalReadingPoint | null;
  end: LogicalReadingPoint | null;
  backward: boolean;
};
type Reader = {
  owns(selection: Selection): boolean;
  capture(selection: Selection): LogicalSelectionSnapshot | null;
  restore(value: LogicalSelectionSnapshot, signal: AbortSignal): Promise<boolean>;
};
let reader: Reader | null = null;

/** A reader advertises only ranges whose missing interiors can be copied
 * from authenticated logical content. Native focus/endpoints remain pinned. */
export function registerLogicalSelectionReader(value: Reader): void {
  reader = value;
}
export function logicalSelectionOwned(selection: Selection): boolean {
  return reader?.owns(selection) ?? false;
}
export const captureLogicalSelection = (selection: Selection): LogicalSelectionSnapshot | null =>
  reader?.capture(selection) ?? null;
export const restoreLogicalSelection = (
  value: LogicalSelectionSnapshot,
  signal: AbortSignal,
): Promise<boolean> => reader?.restore(value, signal) ?? Promise.resolve(false);
