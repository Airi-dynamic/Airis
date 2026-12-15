import { logicalRangeRefValid } from "../logical/logical-range.mjs";
/** HTML and V2 remain readable. V3 carries the compiler's text projection so
 * directory search need not construct every rich row in the browser. */
export function tocRecordPayload(text) {
  if (!text.startsWith("{")) return null;
  const value = JSON.parse(text);
  if (value?.version === 4) {
    if (
      typeof value.prefix !== "string" ||
      typeof value.suffix !== "string" ||
      ![value.rows, value.text, value.markup, value.ids].every(logicalRangeRefValid) ||
      value.rows.count !== value.ids.count
    )
      throw Error("目录范围载荷格式无效");
    return value;
  }
  if (
    (value?.version !== 2 && value?.version !== 3) ||
    typeof value.prefix !== "string" ||
    typeof value.suffix !== "string" ||
    !Array.isArray(value.rows) ||
    value.rows.some((row) =>
      value.version === 2
        ? typeof row !== "string"
        : !row ||
          typeof row.html !== "string" ||
          typeof row.id !== "string" ||
          typeof row.depth !== "number" ||
          typeof row.part !== "string" ||
          typeof row.crumbText !== "string" ||
          typeof row.sourceText !== "string" ||
          typeof row.searchText !== "string",
    )
  )
    throw Error("目录分行载荷格式无效");
  return value;
}
