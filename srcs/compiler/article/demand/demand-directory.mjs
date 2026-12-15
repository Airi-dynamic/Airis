import { demandPosition } from "./demand-contributions.mjs";
export const MAX_DEMAND_DIRECTORY_ROWS = 256;

export function demandDirectoryRange({ from = 0, limit = MAX_DEMAND_DIRECTORY_ROWS } = {}) {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_DEMAND_DIRECTORY_ROWS
  )
    throw Object.assign(Error("invalid demand directory range"), {
      code: "DEVELOPMENT_DIRECTORY_RANGE",
      statusCode: 400,
    });
  return { from, limit };
}
export function demandDirectoryRows(rows, results) {
  return [...rows].map(({ ordinal, part }) => {
    const sourcePosition = demandPosition(part);
    if (part.kind === "pending")
      return {
        kind: results.has(part.input) ? "ready" : "pending",
        id: ordinal,
        input: part.input,
        sourcePosition,
      };
    if (part.kind === "ready")
      return { kind: "ready", id: ordinal, body: part.result.block.body, sourcePosition };
    return { kind: "literal", id: ordinal, utf16Length: part.text.length };
  });
}
