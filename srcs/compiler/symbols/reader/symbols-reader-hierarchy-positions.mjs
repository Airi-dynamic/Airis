/** Exact captured prepare positions; never infer a hierarchy from nearby declarations. */
import { canonical } from "../../storage/content-identity.mjs";

const states = new Set(["result", "queried-empty", "not-covered", "failed", "unsupported"]);
export function hierarchyPreparePositions(items, context) {
  const positions = new Map();
  for (const row of items) {
    if (
      !Number.isSafeInteger(row.offset) ||
      row.offset < 0 ||
      !states.has(row.status) ||
      !Array.isArray(row.items) ||
      row.items.some((id) => !/^[a-f0-9]{64}$/u.test(id)) ||
      (row.status !== "result" && row.items.length)
    )
      throw Error("Invalid hierarchy preparation position");
    const { offset, ...value } = row;
    const answer = { ...value, context },
      key = canonical(answer);
    const previous = positions.get(offset);
    if (!previous) positions.set(offset, { answer, key });
    else if (previous.key !== key) {
      const conflict = {
        status: "not-covered",
        reason: "conflicting-hierarchy-preparation-queries",
        items: [],
        context,
      };
      positions.set(offset, { answer: conflict, key: canonical(conflict) });
    }
  }
  return positions;
}
