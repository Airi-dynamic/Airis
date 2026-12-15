/** Account for the document worker and every nested highlighter that is
 * actually started. Persistent syntax compilation highlights in its parent. */
export function documentResources(
  bytes,
  plan,
  {
    incrementalSyntax = false,
    inputOverheadBytes = 0,
    blockFrontend = true,
    blockAll = true,
    highlightLanes = 2,
    taskGraph = process.env.AIRI_COMPILER_TASK_GRAPH === "1",
  } = {},
) {
  if (!Number.isSafeInteger(inputOverheadBytes) || inputOverheadBytes < 0)
    throw Error("invalid document input overhead");
  if (![1, 2, 4].includes(highlightLanes)) throw Error("highlight lanes must be 1, 2 or 4");
  if (taskGraph && !incrementalSyntax)
    return {
      blockWorkers: blockFrontend && (blockAll || bytes >= 8 * 2 ** 20) ? 1 : 0,
      highlightWorkers: 1,
      cpuSlots: 1,
      memoryBytes: 256 * 2 ** 20 + bytes * 320 + inputOverheadBytes,
    };
  const highlightWorkers =
    !incrementalSyntax && plan.profile === "speed" && bytes >= 8 * 2 ** 20 && plan.workers >= 4
      ? Math.min(highlightLanes, Math.floor(plan.workers / 2))
      : 1;
  const children = highlightWorkers > 1 ? highlightWorkers : 0;
  return {
    highlightWorkers,
    cpuSlots: 1 + children,
    memoryBytes: 128 * 2 ** 20 + bytes * 320 + children * 256 * 2 ** 20 + inputOverheadBytes,
  };
}
