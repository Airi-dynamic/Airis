import type { LogicalDocument, LogicalDocumentInterval, LogicalDocumentNode } from "../logical-document";
import type { LogicalLayoutRow, LogicalRangePrecision } from "../logical-geometry";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";

export type LogicalPaintRow = {
  key: string;
  from: number;
  to: number;
  /** Coordinates relative to the requested fragment, never its book prefix. */
  top: number;
  height: number;
  node: LogicalDocumentNode | null;
  /** Observed whitespace Text with no native rectangle or layout advance. */
  nativeEmptyText?: true;
};
export type LogicalPaintBounds = {
  left: number;
  top: number;
  width: number;
  height: number;
};
export type LogicalPaintInputs = {
  /** A candidate source identity. Native appearance, CSS/font dependencies
   * and boundary validity must still be proved before reusing any pixels. */
  sourceIdentity: string | null;
  range: LogicalDocumentInterval;
  origin: { key: string; offset: number; bounds: LogicalPaintBounds };
  rows: LogicalPaintRow[];
  support: LogicalPaintRow[];
  /** Actual native ancestor boxes, including the prepared article. The CSS
   * consumer must prove which bounds/attributes affect its pixels; their mere
   * presence is not an independence or native raster reuse certificate. */
  context: {
    tag: string;
    namespace: string | null;
    attributes: [string, string][];
    bounds: LogicalPaintBounds;
  }[];
  precision: LogicalRangePrecision;
};

/** This receipt is assembled from the reader's already authenticated window,
 * not another address walk or a document-wide content/state map. Placement is
 * separate from local source identity; every native attribute is retained as
 * context evidence for the renderer's own dependency proof. */
export function logicalPaintInputs({
  source,
  range,
  top,
  origin,
  rows,
  nodes,
  nativeEmptyText,
  element,
  root,
  precision,
}: {
  source: LogicalDocument;
  range: LogicalDocumentInterval;
  top: number;
  origin: string;
  rows: Iterable<LogicalLayoutRow>;
  nodes: ReadonlyMap<string, LogicalDocumentNode>;
  nativeEmptyText?: ReadonlySet<string>;
  element: HTMLElement;
  root: HTMLElement;
  precision: LogicalRangePrecision;
}): LogicalPaintInputs {
  const selected: LogicalPaintRow[] = [],
    support: LogicalPaintRow[] = [],
    context: LogicalPaintInputs["context"] = [],
    anchor = element.getBoundingClientRect();
  const bounds = (node: Element): LogicalPaintBounds => {
    const box = node.getBoundingClientRect();
    return { left: box.left - anchor.left, top: box.top - anchor.top, width: box.width, height: box.height };
  };
  for (const row of rows) {
    const value = {
      key: row.key,
      from: row.from,
      to: row.to,
      top: row.top - top,
      height: row.height,
      node: nodes.has(row.key) ? structuredClone(nodes.get(row.key)!) : null,
      ...(nativeEmptyText?.has(row.key) ? { nativeEmptyText: true as const } : {}),
    };
    (row.from < range.to && row.to > range.from ? selected : support).push(value);
  }
  selected.sort((left, right) => left.from - right.from);
  support.sort((left, right) => left.from - right.from);
  for (
    let parent: HTMLElement | null = element === root ? root : element.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    context.push({
      tag: parent.localName,
      namespace: parent.namespaceURI,
      attributes: [...parent.attributes].map(({ name, value }) => [name, value]),
      bounds: bounds(parent),
    });
    if (parent === root) break;
  }
  // A placed shard ordinal belongs to the separate authenticated placement
  // directory. All authored fields and source CAS roots remain in the receipt.
  const body = (row: LogicalPaintRow) => {
    if (!row.node) return null;
    if (row.node.type !== "shard" || !source.shardPositions) return row.node;
    const { shard: _placement, ...model } = row.node;
    return model;
  };
  return {
    sourceIdentity:
      selected.length && selected.every((row) => row.node !== null)
        ? "logical-paint-source/1:" + portableIndexCodec.digest(JSON.stringify(selected.map(body)))
        : null,
    range: { ...range },
    origin: {
      key: origin,
      offset: 0,
      bounds: { left: 0, top: 0, width: anchor.width, height: anchor.height },
    },
    rows: selected,
    support,
    context,
    precision,
  };
}
