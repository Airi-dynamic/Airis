/** Edit coordinates are UTF-16 offsets in the accepted author generation.
 * Constructing the new input ourselves proves unchanged ranges; no repeated
 * comparison of the whole prefix/tail is needed. Input construction is counted. */
export function applyAuthorEdits(before, edits) {
  if (typeof before !== "string" || !before.isWellFormed()) throw Error("invalid author source");
  if (!Array.isArray(edits)) throw Error("invalid Markdown edits");
  const splitsSurrogate = (offset) => {
    const left = before.charCodeAt(offset - 1),
      right = before.charCodeAt(offset);
    return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
  };
  let cursor = 0,
    lastStart = -1,
    changed = false;
  const parts = [];
  const captured = edits.map((edit) => {
    if (
      !edit ||
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < cursor ||
      edit.start <= lastStart ||
      edit.end < edit.start ||
      edit.end > before.length ||
      typeof edit.text !== "string"
    )
      throw Error("invalid Markdown snapshot edit range");
    const copy = { start: edit.start, end: edit.end, text: edit.text };
    if (splitsSurrogate(copy.start) || splitsSurrogate(copy.end) || !copy.text.isWellFormed())
      throw Error("Markdown edit splits a Unicode character or contains an unpaired UTF-16 surrogate");
    parts.push(before.slice(cursor, copy.start), copy.text);
    changed ||= before.slice(copy.start, copy.end) !== copy.text;
    cursor = copy.end;
    lastStart = copy.start;
    return copy;
  });
  const newEnd = parts.reduce((sum, part) => sum + part.length, 0);
  parts.push(before.slice(cursor));
  return {
    source: parts.join(""),
    edits: captured,
    change: changed ? { start: captured[0].start, oldEnd: cursor, newEnd } : null,
  };
}

/** Reversible editor patches use old-generation offsets. The saved file is a
 * frozen input, not a substitute for proving which generation was edited. */
export function restoreAuthorEditBase(after, edits) {
  if (typeof after !== "string" || !after.isWellFormed() || !Array.isArray(edits))
    throw Error("invalid saved author edits");
  let oldCursor = 0,
    newCursor = 0,
    lastStart = -1,
    delta = 0;
  const parts = [];
  for (const edit of edits) {
    if (
      !edit ||
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < oldCursor ||
      edit.start <= lastStart ||
      edit.end < edit.start ||
      typeof edit.text !== "string" ||
      !edit.text.isWellFormed() ||
      typeof edit.removedText !== "string" ||
      !edit.removedText.isWellFormed() ||
      edit.removedText.length !== edit.end - edit.start
    )
      throw Error("invalid reversible author edit");
    const start = edit.start + delta,
      end = start + edit.text.length;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < newCursor ||
      end > after.length ||
      after.slice(start, end) !== edit.text
    )
      throw Error("saved author edit does not match captured input");
    parts.push(after.slice(newCursor, start), edit.removedText);
    oldCursor = edit.end;
    newCursor = end;
    lastStart = edit.start;
    delta += edit.text.length - edit.removedText.length;
  }
  parts.push(after.slice(newCursor));
  const before = parts.join("");
  const applied = applyAuthorEdits(before, edits);
  if (applied.source !== after) throw Error("author edits do not reproduce captured input");
  return { before, ...applied };
}
