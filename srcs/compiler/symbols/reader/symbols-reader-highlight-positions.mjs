/** Query-level serialization and answer interning; never infer highlight answers. */
import { canonical } from "../../storage/content-identity.mjs";
const statuses = new Set(["result", "queried-empty", "not-covered", "failed", "unsupported"]);
export function documentHighlightPositions(items, file, context) {
  const positions = new Map(),
    answers = new Map();
  let serializedQueries = 0;
  const conflict = { status: "not-covered", reason: "conflicting-document-highlight-queries", items: [] };
  const conflictRecord = { answer: conflict, key: canonical(conflict) };
  for (const row of items) {
    if (
      !Number.isSafeInteger(row.offset) ||
      row.offset < 0 ||
      !statuses.has(row.status) ||
      !Array.isArray(row.items)
    )
      throw Error("invalid document highlight query");
    const answer = { status: row.status, items: row.items, context: context ?? null };
    const key = canonical(answer);
    serializedQueries++;
    let record = answers.get(key);
    if (!record) {
      record = { answer, key };
      answers.set(key, record);
    }
    const offsets = new Set([
      row.offset,
      ...row.items.filter((item) => item.file === file).map((item) => item.start),
    ]);
    for (const offset of offsets) {
      const old = positions.get(offset);
      positions.set(offset, old && old.key !== key ? conflictRecord : record);
    }
  }
  return { positions, serializedQueries, distinctAnswers: answers.size };
}
