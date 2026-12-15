import type { LogicalDocument } from "../logical-document";
import { LogicalRange, type LogicalRangeRef, type LogicalRangePage } from "../logical-range";
import type { LogicalAddressIndex } from "../logical-addresses";
import type { LogicalVisibilityReference } from "./logical-visibility";
import {
  withLogicalStatePages,
  readLogicalStatePage,
  logicalStateIndex,
  withLogicalStateIndex,
} from "./logical-state-store";
import { uniformLogicalUnitWriter } from "../logical-range-build";
import { logicalStateChanges } from "./logical-state-changes";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { logicalAddressFile } from "../../../shared/logical/logical-addresses.mjs";
import type { DslInspectionScope } from "../../dsl/inspection/dsl-inspection-model";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

type Root = {
  root: LogicalRangeRef;
  outline?: LogicalAddressIndex["root"] | null;
  outlineVisibility?: { rows: string; root: LogicalRangeRef };
};
/** Combine immutable bit ranges through their summaries. Uniform branches
 * are reused without reading their members or writing individual decisions. */
async function combineBody(
  left: LogicalRangeRef,
  right: LogicalRangeRef,
  union: boolean,
  signal: AbortSignal,
) {
  if (left.count !== right.count) throw Error("选择根的排版长度不一致");
  if (left.digest === right.digest) return left;
  const a = new LogicalRange<null>(left, document.baseURI, undefined, undefined, readLogicalStatePage),
    b = new LogicalRange<null>(right, document.baseURI, undefined, undefined, readLogicalStatePage),
    budget = createReaderTaskBudget(signal);
  return withLogicalStatePages(signal, async (pages) => {
    const uniform = uniformLogicalUnitWriter((page) => pages.write(page), signal);
    const visit = async (
      ref: LogicalRangeRef,
      start: number,
      peer?: LogicalRangeRef,
    ): Promise<LogicalRangeRef> => {
      const pause = budget();
      if (pause) await pause;
      if (union ? ref.extent === ref.count : ref.extent === 0) return ref;
      // Fixed selections are normally pages over the very same ordinal
      // ranges. Preserve the peer's aggregate down that shared frontier.
      if (peer && (ref.digest === peer.digest || (union ? ref.extent === 0 : ref.extent === ref.count)))
        return peer;
      const other =
        peer?.extent ?? (await b.prefix(start + ref.count, signal)) - (await b.prefix(start, signal));
      if (union ? other === 0 : other === ref.count) return ref;
      if (union ? other === ref.count : other === 0) return peer ?? uniform(ref.count, union);
      const [page, opposite] = await Promise.all([a.page(ref, signal), peer && b.page(peer, signal)]);
      let next: LogicalRangePage<null>;
      if (page.children) {
        const children: LogicalRangeRef[] = [];
        const siblings = opposite?.children;
        const aligned =
          siblings?.length === page.children.length &&
          page.children.every((child, index) => child.count === siblings[index].count);
        for (const [index, child] of page.children.entries()) {
          children.push(await visit(child, start, aligned ? siblings[index] : undefined));
          start += child.count;
        }
        next = { ...page, children, extent: children.reduce((sum, child) => sum + child.extent, 0) };
      } else if (page.rows) {
        const otherRows: number[] = opposite?.rows?.map((row) => row.extent) ?? [];
        if (!opposite?.rows)
          for await (const row of b.range(start, start + ref.count, signal)) otherRows.push(row.extent);
        const rows = page.rows.map((row, at) => ({
          value: null,
          extent: Number(union ? row.extent > 0 || otherRows[at] > 0 : row.extent > 0 && otherRows[at] > 0),
        }));
        next = { ...page, rows, extent: rows.reduce((sum, row) => sum + row.extent, 0) };
      } else throw Error("选择根不是可组合的显隐范围");
      // Union can only add bits and intersection can only remove them.
      // An unchanged population therefore proves the corresponding root.
      if (next.extent === ref.extent) return ref;
      if (peer && next.extent === peer.extent) return peer;
      return pages.write(next);
    };
    return visit(left, 0, right);
  });
}
async function combine(
  source: LogicalDocument,
  a: Root,
  b: Root,
  union: boolean,
  signal: AbortSignal,
  intersection?: LogicalRangeRef,
): Promise<Root> {
  const root = intersection ?? (await combineBody(a.root, b.root, union, signal));
  const leftVisibility = a.outlineVisibility,
    rightVisibility = b.outlineVisibility;
  let outlineVisibility: Root["outlineVisibility"];
  if (leftVisibility && rightVisibility) {
    if (leftVisibility.rows !== rightVisibility.rows) throw Error("目录选择根不属于同一目录");
    // Intersecting an empty outline cannot bring any heading back. Keep
    // its paired exclusions as well, without merging thousands of IDs.
    if (!union && !leftVisibility.root.extent && a.outline)
      return { root, outline: a.outline, outlineVisibility: leftVisibility };
    if (!union && !rightVisibility.root.extent && b.outline)
      return { root, outline: b.outline, outlineVisibility: rightVisibility };
    outlineVisibility = {
      rows: leftVisibility.rows,
      root: await combineBody(leftVisibility.root, rightVisibility.root, union, signal),
    };
  } else if (!union) {
    // An absent ordinal product only means all-visible when its exclusion
    // root is empty; old filtered products keep the compatible ID path.
    if (!a.outline) outlineVisibility = rightVisibility;
    else if (!b.outline) outlineVisibility = leftVisibility;
  }
  const result = (outline: Root["outline"]) => ({
    root,
    outline,
    ...(outlineVisibility ? { outlineVisibility } : {}),
  });
  let outline = a.outline ?? null;
  const other = b.outline ?? null;
  // Outline stores exclusion bits, hence De Morgan's opposite operation.
  if (union && (!outline || !other)) return result(null);
  if (!union && (!outline || !other)) return result(outline ?? other);
  if (outline?.ref === other?.ref) return result(outline);
  const published = async (digest: string) =>
    portableIndexCodec.utf8(await source.content(logicalAddressFile(digest), digest, signal));
  const tree = logicalStateIndex(signal, published);
  let batch: ([string] | [string, boolean])[] = [];
  const flush = async () => {
    const rows = batch;
    batch = [];
    outline = await withLogicalStateIndex(
      signal,
      async (writer) => (await writer.apply(outline, rows)).root,
      published,
    );
  };
  for await (const change of logicalStateChanges(
    a.outline ?? null,
    other,
    (digest) => tree.store.get(digest),
    signal,
  )) {
    if (union && change.after === undefined) batch.push([change.key]);
    if (!union && change.before === undefined) batch.push([change.key, true]);
    if (batch.length === 64) await flush();
  }
  if (batch.length) await flush();
  return result(outline);
}
export async function logicalSelectionRoot(
  source: LogicalDocument,
  scope: DslInspectionScope,
  signal: AbortSignal,
): Promise<LogicalVisibilityReference | undefined> {
  const reference = source.sourceMembers?.reference;
  if (!reference?.selections || !reference.coverageLayout) return;
  const base: Root = { root: reference.coverageLayout };
  const dimension = async (keys: string[]) => {
    let result: Root | undefined;
    for (const key of keys) {
      const value = reference.selections![key];
      if (!value) throw Error("选择目录缺少类型或分工：" + key);
      result = result ? await combine(source, result, value, true, signal) : value;
    }
    return result ?? base;
  };
  const types = await dimension(scope.types.map((type) => "type:" + type));
  const lanes = await dimension(scope.lanes.map((lane) => "lane:" + lane));
  const pair =
    scope.types.length === 1 && scope.lanes.length === 1
      ? reference.intersections?.[scope.types[0] + ":" + scope.lanes[0]]
      : undefined;
  // An unselected dimension applies no restriction. Keep a fixed public
  // root's identity instead of rebuilding its intersection with coverage.
  const { root, outline, outlineVisibility } = !scope.types.length
    ? lanes
    : !scope.lanes.length
      ? types
      : await combine(source, types, lanes, false, signal, pair?.[0]);
  return {
    document: reference.document,
    layout: reference.layout,
    root,
    scope: root.digest,
    outline,
    ...(outlineVisibility
      ? {
          outlineVisibility: {
            ...outlineVisibility,
            exclusions: outline ?? null,
          },
        }
      : {}),
  };
}
