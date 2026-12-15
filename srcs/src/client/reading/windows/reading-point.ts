/** A reading point belongs to authored content, not one mounted Text object.
 * UTF-16 coordinates match DOM Range and the compiler's logical text ranges. */
export type LogicalReadingPoint = {
  owner: string;
  offset: number;
  affinity?: "forward" | "backward";
};

const retained = new Set<readonly LogicalReadingPoint[]>();
/** An active interaction protects only its addressed endpoints. The owning
 * operation releases them through its ordinary cancellation lifetime. */
export function retainReadingPoints(points: readonly LogicalReadingPoint[], signal: AbortSignal): void {
  signal.throwIfAborted();
  retained.add(points);
  signal.addEventListener("abort", () => retained.delete(points), { once: true });
}
export function* retainedReadingPoints(): Generator<LogicalReadingPoint> {
  for (const points of retained) yield* points;
}

export function captureReadingPoint(node: Text, offset: number): LogicalReadingPoint | null {
  const owner = node.parentElement?.closest<HTMLElement>("[id]");
  if (!owner?.id || !owner.closest(".content")) return null;
  const cursor = document.createTreeWalker(owner, NodeFilter.SHOW_TEXT);
  let before = 0;
  for (let current = cursor.nextNode(); current; current = cursor.nextNode()) {
    if (current === node)
      return {
        owner: owner.id,
        offset: before + offset,
        // Equal UTF-16 positions can lie on opposite sides of a native inline
        // boundary. Copying to a neighbouring grid cell can add a separator.
        ...(offset === node.length
          ? { affinity: "backward" as const }
          : offset === 0
            ? { affinity: "forward" as const }
            : {}),
      };
    before += current.nodeValue?.length ?? 0;
  }
  return null;
}

/** Destination preparation mounts the addressed owner before committing flow.
 * Resolving the point scans only that owner's current text window. */
export function resolveReadingPoint(
  point: LogicalReadingPoint,
  scope: ParentNode = document,
): { node: Text; offset: number } | null {
  const owner = scope.querySelector<HTMLElement>(`[id="${CSS.escape(point.owner)}"]`);
  if (!owner?.closest(".content")) return null;
  const cursor = document.createTreeWalker(owner, NodeFilter.SHOW_TEXT);
  let offset = point.offset,
    last: Text | null = null;
  for (let node = cursor.nextNode(); node; node = cursor.nextNode()) {
    const length = node.nodeValue?.length ?? 0;
    if (offset < length || (offset === length && point.affinity === "backward"))
      return { node: node as Text, offset };
    offset -= length;
    last = node as Text;
  }
  return offset === 0 && last ? { node: last, offset: last.length } : null;
}
