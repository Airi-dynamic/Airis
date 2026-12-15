import { diffModel } from "../../scripts/review/diff-model.mjs";
import { sourceModel } from "../../scripts/review/source.mjs";

/** The existing parsers remain the only semantic implementation. Store only
 * JSON model values, never document paths, author ranges or highlight tokens. */
export function parseReviewModel({ manifest, dialect, mode, body }) {
  try {
    if (!["diff", "source"].includes(dialect)) throw Error("unknown review model dialect");
    return JSON.parse(JSON.stringify((dialect === "source" ? sourceModel : diffModel)(manifest, mode, body)));
  } catch (error) {
    throw Object.assign(error, { code: "REVIEW_MODEL_INVALID" });
  }
}

export function isReviewModel(model) {
  if (
    !model ||
    !/^[a-z][a-z0-9-]*$/u.test(model.id ?? "") ||
    !["source", "arithmetic", "semantic"].includes(model.mode) ||
    !Object.hasOwn(model, "title") ||
    (model.mode === "source"
      ? model.snapshot !== null
      : model.version !== 2 || !/^[a-f0-9]{64}$/u.test(model.snapshot ?? "")) ||
    !Array.isArray(model.blocks) ||
    !model.blocks.length ||
    !Array.isArray(model.notes) ||
    !Array.isArray(model.events) ||
    !Array.isArray(model.mismatch) ||
    !model.mismatch.every((value) => typeof value === "string") ||
    Object.hasOwn(model, "document")
  )
    return false;
  for (const block of model.blocks) {
    if (!block || !Array.isArray(block.rows)) return false;
    for (const side of ["before", "after"]) {
      const ref = block[side];
      if (
        !ref ||
        ref.side !== side ||
        !(ref.path === null || typeof ref.path === "string") ||
        !Number.isSafeInteger(ref.start) ||
        ref.start < 0 ||
        !Array.isArray(ref.lines) ||
        !ref.lines.every((line) => typeof line === "string") ||
        ref.text !== ref.lines.join("\n") ||
        !Array.isArray(ref.mismatch) ||
        !ref.mismatch.every(
          (line) => Number.isSafeInteger(line) && line >= ref.start && line < ref.start + ref.lines.length,
        ) ||
        Object.hasOwn(ref, "tokens")
      )
        return false;
    }
    for (const row of block.rows) {
      if (!row || !["equal", "modified", "deleted", "added"].includes(row.kind)) return false;
      if (row.display !== undefined && !["expanded", "collapsed", "omit"].includes(row.display)) return false;
      for (const side of ["before", "after"]) {
        if (
          row[side + "Role"] !== undefined &&
          !["change", "core", "peripheral"].includes(row[side + "Role"])
        )
          return false;
        if (
          row[side + "State"] !== undefined &&
          !["expanded", "collapsed", "omit"].includes(row[side + "State"])
        )
          return false;
      }
      for (const [index, side] of [
        ["old", "before"],
        ["new", "after"],
      ])
        if (
          row[index] !== null &&
          (!Number.isSafeInteger(row[index]) || row[index] < 0 || row[index] >= block[side].lines.length)
        )
          return false;
      if (row.old === null && row.new === null) return false;
    }
  }
  return (
    model.notes.every(
      (note) =>
        note &&
        ["before", "after"].includes(note.side) &&
        typeof note.file === "string" &&
        Number.isSafeInteger(note.line) &&
        typeof note.text === "string",
    ) &&
    model.events.every((event) => event && typeof event.file === "string" && typeof event.kind === "string")
  );
}
