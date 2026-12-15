import { iterateDslBlockLines } from "../../dsl/syntax/dsl-annotation-model.mjs";

/** Filetree source is scanned once. Positions refer to the original UTF-16
 * text, including CRLF/CR separators; no whole-block line or span table lives
 * beside the source. The same cursor feeds materialized and paged consumers. */
export function filetreeSourceLines(body, fail) {
  return iterateDslBlockLines(String(body ?? ""), "filetree", fail);
}
