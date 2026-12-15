export type MatrixLayoutSummary = { tracks: string };
const prepared = new WeakMap<HTMLElement, { summary: MatrixLayoutSummary; identity: string }>();
export function preparedMatrixLayout(block: HTMLElement) {
  return prepared.get(block);
}
export function setPreparedMatrixLayout(block: HTMLElement, summary: MatrixLayoutSummary, identity: string) {
  prepared.set(block, { summary, identity });
}
export function transferPreparedMatrixLayout(live: HTMLElement, source: HTMLElement) {
  const value = prepared.get(source);
  if (value) prepared.set(live, value);
}
