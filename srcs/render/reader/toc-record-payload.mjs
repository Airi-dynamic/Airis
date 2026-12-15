import { parseFragment } from "parse5";
import {
  LogicalRangeWriter,
  logicalTextChunks,
} from "../../compiler/logical/storage/logical-range-writer.mjs";
import { tocSearchText } from "../../src/shared/search/toc-search-text.mjs";
const attribute = (node, name) => node.attrs?.find((attr) => attr.name === name)?.value;
const text = (node) => node.value ?? (node.childNodes ?? []).map(text).join("");
const tree = {
  text: (node) => (node.nodeName === "#text" ? node.value : null),
  children: (node) => node.childNodes ?? [],
  tag: (node) => node.tagName,
  attribute,
};

/** Preserve exact trusted row markup. Production emits bounded range pages
 * for structure, text, markup and ID lookup; inline updates retain V3 records. */
export function packTocRecords(markup, { emit, rangeOptions, seal } = {}) {
  const fragment = parseFragment(markup, { sourceCodeLocationInfo: true });
  const list = fragment.childNodes.find((node) => node.tagName);
  if (list?.tagName !== "ul") return markup;
  const rows = list.childNodes.filter((node) => node.tagName);
  if (
    rows.length < 64 ||
    rows.some(
      (node) =>
        node.tagName !== "li" ||
        !node.attrs.some((attr) => attr.name === "data-depth") ||
        !node.attrs.some((attr) => attr.name === "class" && attr.value.split(/\s+/u).includes("nav-item")) ||
        !node.sourceCodeLocation,
    )
  )
    return markup;
  const nested = (node) =>
    (node.childNodes ?? []).some(
      (child) =>
        (child.tagName === "li" &&
          child.attrs.some(
            (attr) => attr.name === "class" && attr.value.split(/\s+/u).includes("nav-item"),
          )) ||
        nested(child),
    );
  if (rows.some(nested)) return markup;
  const start = rows[0].sourceCodeLocation.startOffset;
  const end = rows.at(-1).sourceCodeLocation.endOffset;
  const records = rows.map((node, index) => {
    const anchor = node.childNodes.find((child) => child.tagName === "a"),
      details = node.childNodes.find((child) =>
        (attribute(child, "class") ?? "").split(/\s+/u).includes("toc-details"),
      );
    return {
      html: markup.slice(
        node.sourceCodeLocation.startOffset,
        rows[index + 1]?.sourceCodeLocation.startOffset ?? end,
      ),
      id: attribute(node, "data-section-id") ?? "",
      depth: Number(attribute(node, "data-depth")) || 1,
      part: attribute(node, "data-reading-part") ?? "",
      crumbText: attribute(anchor ?? {}, "data-crumb-text") ?? (anchor ? text(anchor) : ""),
      sourceText:
        attribute(node, "data-toc-search-text") ??
        attribute(anchor ?? {}, "aria-label") ??
        (anchor ? text(anchor) : ""),
      searchText: tocSearchText(anchor, details, tree),
    };
  });
  const prefix = markup.slice(0, start),
    suffix = markup.slice(end);
  if (!emit) return JSON.stringify({ version: 3, prefix, suffix, rows: records });
  const index = new LogicalRangeWriter(emit, rangeOptions),
    labels = new LogicalRangeWriter(emit, rangeOptions),
    html = new LogicalRangeWriter(emit, rangeOptions),
    ids = new LogicalRangeWriter(emit, rangeOptions);
  let textOffset = 0,
    htmlOffset = 0;
  const appendText = (writer, value, offset) => {
    for (const chunk of logicalTextChunks(value)) writer.append(chunk, chunk.length);
    return { from: offset, to: offset + value.length };
  };
  for (const row of records) {
    const record = {
      id: row.id,
      depth: row.depth,
      part: row.part,
      html: appendText(html, row.html, htmlOffset),
    };
    htmlOffset += row.html.length;
    for (const field of ["crumbText", "sourceText", "searchText"]) {
      record[field] = appendText(labels, row[field], textOffset);
      textOffset += row[field].length;
    }
    index.append(record);
  }
  for (const row of records
    .map((row, ordinal) => ({ id: row.id, ordinal }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)))
    ids.append(row);
  const root = {
    version: 4,
    prefix,
    suffix,
    rows: index.finish(),
    text: labels.finish(),
    markup: html.finish(),
    ids: ids.finish(),
  };
  seal?.();
  return JSON.stringify(root);
}
