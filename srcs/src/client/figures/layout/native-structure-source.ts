import type {
  LogicalDocument,
  LogicalDocumentNode,
  LogicalDocumentPaths,
  LogicalLayoutRecord,
} from "../../logical/logical-document";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

/** Delivery wrappers have no domain meaning. Their authenticated coordinates
 * remain relative to the requested parent, including nested physical pages. */
export async function* nativeStructureChildren(
  source: LogicalDocument,
  parent: LogicalDocumentNode,
  signal: AbortSignal,
  paths?: LogicalDocumentPaths,
) {
  const pending = [
    {
      from: 0,
      iterator: source
        .childrenInRange(parent, 0, parent.span!.count, signal, undefined, false, paths)
        [Symbol.asyncIterator](),
    },
  ];
  try {
    while (pending.length) {
      const frame = pending.at(-1)!;
      const next = await frame.iterator.next();
      if (next.done) {
        pending.pop();
        continue;
      }
      const child = next.value,
        from = frame.from + child.start;
      if (child.node.type === "shard" && child.node.children.count)
        pending.push({
          from,
          iterator: source
            .childrenInRange(child.node, 0, child.node.span!.count, signal, undefined, false, paths)
            [Symbol.asyncIterator](),
        });
      else yield { node: child.node, from };
    }
  } finally {
    await Promise.allSettled(pending.map(({ iterator }) => iterator.return?.(undefined)));
  }
}

export type NativeDisclosureHead = {
  owner: LogicalDocumentNode;
  summary: LogicalDocumentNode;
  from: number;
  to: number;
  ordinal: number;
  end: number;
};

/** Only an independently selectable native summary is a shared control.
 * An atomic component containing both its head and body keeps that unit's
 * existing visibility; selecting its label must never reopen the whole row. */
export async function nativeDisclosureHead(
  source: LogicalDocument,
  summary: LogicalDocumentNode,
  signal: AbortSignal,
  paths?: LogicalDocumentPaths,
): Promise<NativeDisclosureHead | null> {
  if (!source.layout || summary.tag !== "summary" || !summary.parent) return null;
  let owner = await source.node(summary.parent, signal, paths);
  while (owner.type === "shard" && owner.parent) owner = await source.node(owner.parent, signal, paths);
  if (owner.tag !== "details") return null;
  const bounds = await source.position(summary, signal, paths),
    row = await source.layout.locate(bounds.from, signal);
  if (row.value.key !== summary.key || row.start !== bounds.from || row.start + row.extent !== bounds.to)
    return null;
  const outer = await source.position(owner, signal, paths),
    end =
      outer.to === source.manifest.flow!.count
        ? source.layout.root.count
        : await source.layout
            .locate(outer.to, signal)
            .then((row) => (row.start === outer.to ? row.ordinal : null));
  return end === null
    ? null
    : { owner, summary, from: bounds.from, to: bounds.to, ordinal: row.ordinal, end };
}

export async function nativeStructureChild(
  source: LogicalDocument,
  parent: LogicalDocumentNode,
  name: string,
  signal: AbortSignal,
  paths?: LogicalDocumentPaths,
) {
  for await (const child of nativeStructureChildren(source, parent, signal, paths)) {
    if (!child.node.tag) continue;
    const attributes = await source.attributes(child.node, signal);
    if ((attributes.find((row) => row.name === "class")?.value ?? "").split(/\s+/u).includes(name))
      return child.node;
  }
  return null;
}

/** Rows come from the accepted layout directory. A complete small native
 * recipe has no member directory and retains its ordinary renderer. */
export async function nativeStructureSource(
  source: LogicalDocument,
  key: string,
  kind: LogicalLayoutRecord["structure"],
  scrollClass: string,
  bodyClass: string,
  signal: AbortSignal,
  paths?: LogicalDocumentPaths,
) {
  const owner = await source.node(key, signal, paths);
  // A complete component deliberately has one layout row for its whole
  // native formatting context. Its internal tree is not a row directory;
  // the ordinary native text renderer measures the mounted component.
  if (owner.presentation?.mount === "component") return null;
  const content = (await nativeStructureChild(source, owner, "reader-block", signal, paths)) ?? owner,
    scroll = await nativeStructureChild(source, content, scrollClass, signal, paths),
    body = scroll && (await nativeStructureChild(source, scroll, bodyClass, signal, paths));
  if (!body?.span || !body.children.count || body.type !== "element" || !source.layout) return null;
  const position = await source.position(body, signal, paths);
  return {
    owner,
    body,
    async *rows(): AsyncGenerator<LogicalLayoutRecord> {
      const budget = createReaderTaskBudget(signal);
      for await (const row of source.layout!.byExtent(position.from, position.to, signal)) {
        const pause = budget();
        if (pause) await pause;
        if (row.value.from < position.from || row.value.to > position.to || row.value.structure !== kind)
          throw Error("结构领域范围与原生排版目录不一致");
        yield row.value;
      }
    },
  };
}
