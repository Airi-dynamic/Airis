import {
  LogicalDocument,
  logicalDocumentFromPage,
  type LogicalDocumentNode,
  type LogicalDocumentInterval,
  type LogicalDocumentPaths,
  type LogicalWindowPreparation,
} from "../../logical/logical-document";
import { diagramLogicalAddress } from "../../../shared/figures/diagram-records.mjs";
import {
  logicalNativeState,
  nativeFoldSelector,
  type NativeFold,
} from "../../logical/state/logical-native-state";

export type DiagramRecordKind = "node" | "group" | "label" | "edge";
export type DiagramNativeRecord = {
  node: LogicalDocumentNode;
  attributes: Map<string, string>;
  range?: LogicalDocumentInterval;
  ordinal?: number;
};
export type DiagramNativeReference = { key: string; range?: LogicalDocumentInterval };
const layers: Record<DiagramRecordKind, string> = {
  node: "dg-nodes",
  group: "dg-groups",
  label: "dg-labels",
  edge: "dg-relations",
};

/** The published logical tree owns presentation and domain metadata together.
 * Only a requested member or a bounded child range is decoded; no all-record
 * table or detached copy of the graph is retained by this reader. */
export class DiagramRecordSource {
  constructor(
    readonly document: LogicalDocument,
    readonly figure: LogicalDocumentNode,
  ) {}

  private readScope(signal: AbortSignal, paths?: LogicalDocumentPaths) {
    return this.document.componentReadScope(this.figure, signal, paths);
  }

  static async forFigure(
    figure: HTMLElement,
    signal: AbortSignal,
    document?: LogicalDocument,
    paths?: LogicalDocumentPaths,
  ): Promise<DiagramRecordSource | null> {
    const source = document ?? logicalDocumentFromPage();
    if (source && figure.dataset.logicalNode) {
      const node = await source.node(figure.dataset.logicalNode, signal, paths);
      if (
        node.type === "element" &&
        node.children.count &&
        (await source.attributes(node, signal)).some((row) => row.name === "data-diagram")
      )
        return new DiagramRecordSource(source, node);
    }
    const owner = figure.querySelector<HTMLElement>("[data-search-owner][id]");
    if (!source || !owner) return null;
    let node = await source.resolve(owner.id, signal, paths);
    while (node) {
      const attributes = await source.attributes(node, signal);
      if (attributes.some((row) => row.name === "data-diagram"))
        return node.type === "element" && node.children.count ? new DiagramRecordSource(source, node) : null;
      node = node.parent ? await source.node(node.parent, signal, paths) : null;
    }
    return null;
  }

  private async addressed(kind: string, id: string, signal: AbortSignal, paths?: LogicalDocumentPaths) {
    const scope = await this.readScope(signal, paths),
      reference = await (scope?.source.addresses ?? this.document.addresses).get(
        diagramLogicalAddress(this.figure.key, kind, id),
        signal,
      );
    if (!reference) return null;
    const node = await this.document.read(reference, signal, scope ?? undefined, paths);
    if (scope) await this.document.positionManyInScope([node], scope, signal);
    return node;
  }

  async bindShell(figure: HTMLElement, signal: AbortSignal): Promise<void> {
    // The native reader prepared and restored this shell in its own draft.
    // Its state must not be overwritten by the compatibility article owner.
    if (this.document.manifest.nativeWindow) return;
    const pending = [this.figure];
    while (pending.length) {
      const node = pending.pop()!,
        attributes = await this.document.attributes(node, signal),
        classes = (attributes.find((row) => row.name === "class")?.value ?? "").split(/\s+/u).filter(Boolean);
      if (node.key === this.figure.key) figure.dataset.logicalNode = node.key;
      else if (node.tag && classes.length)
        figure
          .querySelector(node.tag + classes.map((name) => "." + CSS.escape(name)).join(""))
          ?.setAttribute("data-logical-node", node.key);
      if (
        ["summary", "button", "svg", "template"].includes(node.tag ?? "") ||
        classes.some((name) =>
          ["dg-nodes", "dg-labels", "dg-groups", "dg-relations", "reader-block-guide"].includes(name),
        )
      )
        continue;
      for await (const child of this.document.children(node, 0, node.children.count, signal))
        pending.push(child);
    }
    const controls = [...figure.querySelectorAll<HTMLElement>(nativeFoldSelector)],
      state = logicalNativeState(this.document),
      saved = await state.read(
        controls.flatMap((node) => (node.dataset.logicalNode ? [node.dataset.logicalNode] : [])),
        signal,
      );
    for (const control of controls) {
      const value = saved.get(control.dataset.logicalNode ?? "") as NativeFold | undefined;
      if (!value) continue;
      control.hidden = value.hidden;
      if (control instanceof HTMLDetailsElement && value.open !== undefined) control.open = value.open;
    }
    await state.capture(controls);
  }

  async get(
    kind: DiagramRecordKind,
    id: string,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<DiagramNativeRecord | null> {
    const node = await this.addressed(kind, id, signal, paths);
    return node ? this.record(node, signal) : null;
  }

  private async record(node: LogicalDocumentNode, signal: AbortSignal): Promise<DiagramNativeRecord> {
    return {
      node,
      attributes: new Map((await this.document.attributes(node, signal)).map((a) => [a.name, a.value])),
    };
  }

  async *records(
    kind: DiagramRecordKind,
    signal: AbortSignal,
    positioned = false,
    paths?: LogicalDocumentPaths,
  ): AsyncGenerator<DiagramNativeRecord> {
    const count = this.figure.component?.records?.[kind];
    if (count !== undefined) {
      yield* this.recordRange(kind, 0, count, signal, positioned, paths);
      return;
    }
    const layer = await this.addressed("layer", layers[kind], signal, paths);
    if (!layer) return;
    const origin = positioned ? (await this.document.position(layer, signal, paths)).from : 0;
    const children = async function* (this: DiagramRecordSource, parent: LogicalDocumentNode) {
      if (positioned)
        yield* this.document.childrenInRange(parent, 0, parent.span!.count, signal, undefined, false, paths);
      else
        for await (const node of this.document.children(parent, 0, parent.children.count, signal, paths))
          yield { node, start: 0 };
    };
    // Physical transport shells can divide a native layer. Their child ranges
    // remain transparent to domain order and are released after each descent.
    const walk = async function* (
      this: DiagramRecordSource,
      parent: LogicalDocumentNode,
      from: number,
    ): AsyncGenerator<DiagramNativeRecord> {
      for await (const child of children.call(this, parent)) {
        const node = child.node,
          start = from + child.start;
        if (node.type === "shard") yield* walk.call(this, node, start);
        else if (node.tag)
          yield {
            ...(await this.record(node, signal)),
            ...(positioned ? { range: { from: start, to: start + node.span!.count } } : {}),
          };
      }
    };
    yield* walk.call(this, layer, origin);
  }

  async element(node: LogicalDocumentNode, signal: AbortSignal): Promise<HTMLElement> {
    const position = await this.document.position(node, signal);
    // Use the common native preparation, including HTML5 slices, owner
    // placement and namespaces. The temporary ancestor path has no siblings.
    const root = await this.document.prepare(position.from, position.to, signal);
    const element = root.querySelector<HTMLElement>(`[data-logical-node="${node.key}"]`);
    if (!element) throw Error("图形原生记录未能准备");
    element.remove();
    return element;
  }

  /** Author-order domain access shares the generation's native identities.
   * New products resolve only the requested ordinal addresses; legacy products
   * retain their complete logical scan until the requested range is reached. */
  async *recordRange(
    kind: DiagramRecordKind,
    from: number,
    to: number,
    signal: AbortSignal,
    positioned = true,
    paths?: LogicalDocumentPaths,
  ): AsyncGenerator<DiagramNativeRecord & { ordinal: number }> {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from)
      throw RangeError("图形记录范围无效");
    if (from === to) return;
    const count = this.figure.component?.records?.[kind];
    if (count === undefined) {
      let ordinal = 0;
      for await (const record of this.records(kind, signal, true, paths)) {
        if (ordinal >= from) yield { ...record, ordinal };
        if (++ordinal === to) return;
      }
      return;
    }
    const scope = await this.readScope(signal, paths);
    for (let start = from; start < Math.min(to, count); start += 16) {
      signal.throwIfAborted();
      const keys = Array.from({ length: Math.min(16, to - start, count - start) }, (_, offset) =>
        diagramLogicalAddress(this.figure.key, kind + "-ordinal", String(start + offset)),
      );
      const references = await (scope?.source.addresses ?? this.document.addresses).getMany(keys, signal);
      await this.document.prepareDescriptors(references.values(), signal, scope ?? undefined);
      const descriptors = await Promise.allSettled(
        keys.map(async (key) => {
          const reference = references.get(key);
          if (!reference) throw Error("图形顺序记录缺失");
          return this.document.read(reference, signal, scope ?? undefined, paths);
        }),
      );
      const nodes = descriptors.map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      const [attributes, positions] = await Promise.allSettled([
        this.document.prepareAttributePages(nodes, signal),
        positioned
          ? scope
            ? this.document.positionManyInScope(nodes, scope, signal)
            : this.document.positionMany(nodes, signal, paths)
          : Promise.resolve(undefined),
      ]);
      if (attributes.status === "rejected") throw attributes.reason;
      if (positions.status === "rejected") throw positions.reason;
      const ranges = positions.value;
      const records = await Promise.allSettled(
        nodes.map(async (node, offset) => {
          return {
            ...(await this.record(node, signal)),
            ordinal: start + offset,
            ...(ranges ? { range: ranges[offset] } : {}),
          };
        }),
      );
      signal.throwIfAborted();
      for (const record of records) {
        if (record.status === "rejected") throw record.reason;
        yield record.value;
      }
    }
  }

  /** Geometry is derived from this immutable document generation. Keep each
   * native member's authenticated flow interval with its paged geometry, so a
   * requested camera does not resolve the same parent/address path again.
   * Older geometry without that interval uses the ordinary verified lookup. */
  async prepareMemberKeys(
    members: (DiagramNativeReference & { kind?: DiagramRecordKind; ordinal?: number })[],
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<HTMLElement> {
    const scope = await this.readScope(signal, paths);
    const ranges = await Promise.all(
      members.map(async (member) => {
        if (member.range) return member.range;
        if (!scope)
          return this.document.position(await this.document.node(member.key, signal, paths), signal, paths);
        const node = await this.document.read(
          await scope.source.node(member.key, signal),
          signal,
          scope,
          paths,
        );
        return (await this.document.positionManyInScope([node], scope, signal))[0];
      }),
    );
    const runs: LogicalDocumentInterval[] = [];
    ranges.forEach(({ from, to }, index) => {
      const member = members[index],
        previous = members[index - 1],
        run = runs.at(-1);
      // Consecutive author ordinals of one native layer prove that the gap
      // contains only its intervening whitespace/comments. A missing or
      // retained member breaks that run and stays outside this preparation.
      if (
        run &&
        member.kind &&
        member.kind === previous?.kind &&
        previous.ordinal !== undefined &&
        member.ordinal === previous.ordinal + 1 &&
        from >= run.to
      )
        run.to = to;
      else runs.push({ from, to });
    });
    return this.document.prepareRanges(runs, signal, {
      paths: paths && this.document.createReadPaths({ seed: paths }),
    });
  }

  /** Measurement passes consecutive records from one layer's author-order
   * scan. Include their intervening native whitespace/comments in one run,
   * so every ancestor is visited once rather than once per disjoint member.
   * Camera requests use prepareMemberKeys for their arbitrary selections. */
  async prepareRecords(
    records: DiagramNativeRecord[],
    signal: AbortSignal,
    observe?: LogicalWindowPreparation["observe"],
    paths?: LogicalDocumentPaths,
  ): Promise<HTMLElement> {
    await this.readScope(signal, paths);
    const ranges = await Promise.all(
      records.map((record) => record.range ?? this.document.position(record.node, signal, paths)),
    );
    return this.document.prepareRanges(
      ranges.length ? [{ from: ranges[0].from, to: ranges.at(-1)!.to }] : [],
      signal,
      { observe, paths: paths && this.document.createReadPaths({ seed: paths }) },
    );
  }
}
