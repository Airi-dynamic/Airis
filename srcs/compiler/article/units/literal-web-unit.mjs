import { prepareWebFragment } from "./web-fragment.mjs";
import { mapLiteralSourceOccurrences } from "../../document/syntax/literal-source-occurrences.mjs";

export function prepareLiteralWebUnit(part, palette) {
  const prepared = mapLiteralSourceOccurrences(part, (html) => prepareWebFragment(html, palette));
  return {
    html: prepared.text,
    sourceOccurrences: prepared.sourceOccurrences,
    ...(part.preparedWeb ? { prosePart: part } : {}),
  };
}
