import { outlineConnector } from "./outline-track";

export type ExplorerTrack = {
  node: [number, number];
  size: number;
  before?: [number, number];
  after?: [number, number];
};

/** Native rows and the live tree draw only after their wrapping height is known. */
export function layoutExplorerTrack(element: HTMLElement, height: number): void {
  const track = JSON.parse(element.dataset.treeTrack!) as ExplorerTrack,
    [x, y] = track.node,
    start = y - 9,
    end = height - 2,
    half = track.size / 2;
  let d = track.before
    ? `M ${track.before[0]} -2 ${outlineConnector([track.before[0], -2], [x, start])}`
    : `M ${x} ${start}`;
  // The main outline masks its rail at each knot. The row mirror uses the
  // same gap directly, so a detached row needs no document-global mask ID.
  d += ` L ${x} ${y - half} M ${x} ${y + half} L ${x} ${end}`;
  if (track.after) d += ` ${outlineConnector([x, end], [track.after[0], height + track.after[1] - 9])}`;
  const path = element.querySelector(".reader-tree-guides path")!;
  if (path.getAttribute("d") !== d) path.setAttribute("d", d);
}
