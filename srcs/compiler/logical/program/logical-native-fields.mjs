import { createDocumentWebPlacement } from "../../document/input/document-identity-placement.mjs";
import {
  readNativeWebField,
  nativeWebFieldRows,
  nativeWebFieldUnavailable,
} from "./logical-native-field-reader.mjs";
export { readNativeWebField, nativeWebFieldRows } from "./logical-native-field-reader.mjs";

/** Translate local UTF-16 offsets across complete Web field replacements. */
export function nativeWebOffsets(edits) {
  const deltas = [0];
  for (const edit of edits) deltas.push(deltas.at(-1) + edit.text.length - (edit.to - edit.from));
  return (position) => {
    let low = 0,
      high = edits.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (edits[middle].from < position) low = middle + 1;
      else high = middle;
    }
    if (low && position < edits[low - 1].to)
      throw Error("Native source boundary intersects a Web reference field");
    return position + deltas[low];
  };
}
export function applyNativeWebEdits(text, edits, from = 0, to = text.length) {
  const chunks = [];
  let cursor = from;
  for (const edit of edits) {
    if (edit.to <= from && edit.from < from) continue;
    if (edit.from >= to) break;
    if (edit.from < cursor || edit.to > to)
      throw Error("Native Web placement crosses its completed content field");
    chunks.push(text.slice(cursor, edit.from), edit.text);
    cursor = edit.to;
  }
  chunks.push(text.slice(cursor, to));
  return chunks.join("");
}
export async function placeNativeWebField(store, reference, placement, signal) {
  const context =
      typeof placement?.edits === "function" ? placement : createDocumentWebPlacement(placement ?? undefined),
    value = await readNativeWebField(store, reference, signal),
    bytes = await store.get(value.body);
  if (!bytes) throw nativeWebFieldUnavailable();
  const text = bytes.toString("utf8"),
    fields = await nativeWebFieldRows(store, value.fields, signal),
    edits = context.edits({ fields });
  signal?.throwIfAborted();
  return {
    text: applyNativeWebEdits(text, edits),
    edits,
    offset: nativeWebOffsets(edits),
    identities: fields
      .filter((field) => field.key === "id")
      .map(({ from, to, value }) => ({ from, to, value: context.id(value) })),
    // Tags keep the producer's original local coordinates.
    tags: value.tags ? await nativeWebFieldRows(store, value.tags, signal) : null,
  };
}
/** One placement context serves source attributes, compiled Web fields and
 * shard delivery. It never allocates a second family of generated owner IDs. */
export function createNativeWebPlacement(options) {
  const placement = createDocumentWebPlacement(options);
  return {
    ...placement,
    field: (store, reference, signal) => placeNativeWebField(store, reference, placement, signal),
  };
}
