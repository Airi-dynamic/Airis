import type { LogicalAddressIndex } from "../../logical/logical-addresses";
import type { NativeSuffixTargets } from "../measurement/native-suffix-index";

export type TreeLayoutSummary = {
  main: number;
  source: number;
  gap: number;
  maxColumn: number;
  groups: LogicalAddressIndex["root"] | null;
};
type Prepared = { summary: TreeLayoutSummary; targets: Map<string, NativeSuffixTargets>; identity: string };
const prepared = new WeakMap<HTMLElement, Prepared>();
export function preparedTreeLayout(block: HTMLElement) {
  return prepared.get(block);
}
export function setPreparedTreeLayout(block: HTMLElement, value: Prepared) {
  prepared.set(block, value);
}
export function transferPreparedTreeLayout(live: HTMLElement, source: HTMLElement) {
  const value = prepared.get(source);
  if (value) prepared.set(live, value);
}
