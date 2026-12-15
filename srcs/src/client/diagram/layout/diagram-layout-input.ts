import { randomUUID } from "../../../shared/random-uuid.mjs";
import {
  diagramNodeRecord,
  diagramEdgeRecord,
  diagramGmatrixRecord,
} from "../../../shared/figures/diagram-records.mjs";
import { diagramTimingRecord } from "../../../shared/figures/diagram-timing-record.mjs";
import type { GanttPresentation } from "../../figures/gantt/gantt-native-state";
import { LogicalStateWorkspace, type LogicalWorkspaceRecord } from "../../logical/state/logical-state-store";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type {
  DiagramNativeRecord,
  DiagramRecordKind,
  DiagramRecordSource,
} from "../scene/diagram-record-source";
import type { DiagramEdgeStyle } from "../scene/diagram-edge-scene";

export type DiagramInputCounts = Record<DiagramRecordKind, number>;
export type DiagramInputReference = {
  version: 1;
  kind: "diagram-layout-input";
  namespace: string;
  document: string;
  figure: string;
  records?: LogicalWorkspaceRecord[];
};
export type DiagramInputHeader = DiagramInputReference & {
  profile: "statechart" | "topology";
  domain?:
    "eventmodel" | "fishbone" | "mathmatrix" | "scale" | "quadrant" | "structure" | "intervals" | "gantt";
  direction: "down" | "right";
  counts: DiagramInputCounts;
  availableWidth: number;
  viewportHeight: number;
  gantt?: GanttPresentation;
  targets?: string[];
};
export type DiagramTiming = {
  kind: string;
  ordinal?: number;
  point?: string;
  parent?: string;
  start?: number;
  end?: number;
  at?: number;
  until?: number;
  from?: string;
  to?: string;
  time?: number;
  min?: number;
  max?: number;
  unit?: string;
  budget?: number;
  state?: string;
  value?: number;
  low?: number;
  high?: number;
  depth?: number;
  counterUnit?: string;
  count?: number;
};
export type DiagramInputNode = {
  id: string;
  groupId?: string;
  shape?: string;
  event?: { role: string; stage: number };
  fishbone?: { role: string; parent?: string; root?: number; color?: string };
  gmatrix?: { kind: string; flow: number; row?: number; column?: number };
  gauge?: { kind: string; key: string; position?: number; start?: number; end?: number };
  structure?: { kind: string; ordinal: number };
  timing?: DiagramTiming;
  quadrant?: {
    kind: string;
    point: string;
    marker?: string;
    count?: number;
    x: number;
    y: number;
    ordinal: number;
  };
  measure: DiagramMeasuredMember;
};
export type DiagramInputGroup = {
  id: string;
  measure: DiagramMeasuredMember & { x: number; y: number };
  gmatrix?: { kind: string; flow: number; rows?: number; columns?: number; row?: number };
  quadrant?: { slot: string };
  structure?: { parent?: string; ordinal: number };
  timing?: DiagramTiming;
};
export type DiagramInputEdge = DiagramEdgeStyle;

/** The cold producer spills immutable source-derived input to its owned work
 * namespace. It does not build a second complete spec or measurement array.
 * Only the closed reference crosses into the bounded layout consumer. */
export class DiagramLayoutInput {
  readonly workspace: LogicalStateWorkspace;
  private counts: DiagramInputCounts = { node: 0, group: 0, label: 0, edge: 0 };
  constructor(
    readonly reference: DiagramInputReference,
    resident = Boolean(reference.records),
  ) {
    this.workspace = new LogicalStateWorkspace(reference.namespace, {
      memoryBytes: resident ? 2 * 2 ** 20 : 0,
      records: reference.records,
    });
  }

  static create(source: DiagramRecordSource): DiagramLayoutInput {
    return new DiagramLayoutInput(
      {
        version: 1,
        kind: "diagram-layout-input",
        namespace: "staging-work:" + randomUUID(),
        document: source.document.manifest.root,
        figure: source.figure.key,
      },
      true,
    );
  }

  async measured(
    kind: "node" | "group" | "label",
    record: Pick<DiagramNativeRecord, "attributes">,
    measure: DiagramMeasuredMember & { x?: number; y?: number },
    signal: AbortSignal,
  ): Promise<void> {
    const store = this.workspace;
    this.counts[kind]++;
    if (kind === "node") {
      const decoded = diagramNodeRecord((name: string) => record.attributes.get(name)),
        node: DiagramInputNode = {
          id: decoded.id,
          ...(decoded.groupId ? { groupId: decoded.groupId } : {}),
          ...(decoded.event ? { event: decoded.event } : {}),
          ...(decoded.fishbone ? { fishbone: decoded.fishbone } : {}),
          ...(decoded.gmatrix ? { gmatrix: decoded.gmatrix as DiagramInputNode["gmatrix"] } : {}),
          ...(decoded.gauge ? { gauge: decoded.gauge as DiagramInputNode["gauge"] } : {}),
          ...(decoded.structure ? { structure: decoded.structure } : {}),
          ...(decoded.timing ? { timing: decoded.timing as DiagramTiming } : {}),
          ...(decoded.quadrant ? { quadrant: decoded.quadrant as DiagramInputNode["quadrant"] } : {}),
          ...(decoded.attributes?.shape ? { shape: decoded.attributes.shape } : {}),
          measure,
        };
      await store.put(["node", node.id], node, signal);
      await store.put(["node-order", measure.ordinal], node.id, signal);
      if (node.event) {
        await store.put(["event-stage-order", node.event.stage], true, signal);
        await store.put(
          ["event-stage-node", node.event.stage, node.event.role, measure.ordinal],
          measure.ordinal,
          signal,
        );
      }
      if (node.fishbone?.role === "effect") await store.put(["fish-effect"], node.id, signal);
      else if (node.fishbone) {
        await store.put(["fish-reverse", -measure.ordinal], node.id, signal);
        if (node.fishbone.root !== undefined)
          await store.put(["fish-root", node.fishbone.root], node.id, signal);
      }
      if (node.gmatrix) {
        const { kind, flow, row, column } = node.gmatrix;
        if (kind === "operator") await store.put(["gm-flow", flow], { kind, id: node.id }, signal);
        else {
          await store.put(
            ["gm-row-member", flow, row!, measure.ordinal],
            measure.height + (kind === "detail" ? 6 : 0),
            signal,
          );
          if (kind === "cell") await store.put(["gm-col-cell", flow, column!, row!], measure.width, signal);
          else if (kind === "meaning" || kind === "detail")
            await store.put(["gm-" + kind + "-width", flow, row!], measure.width, signal);
        }
      }
      if (node.gauge) {
        const { kind, key, position } = node.gauge;
        if (kind === "card") {
          await store.put(["gauge-card-order", position!, measure.ordinal], node.id, signal);
          await store.put(["gauge-card", key], node.id, signal);
        } else if (kind === "marker") await store.put(["gauge-marker", key], node.id, signal);
        else if (kind === "span") await store.put(["gauge-span-order", measure.ordinal], node.id, signal);
      }
      if (node.quadrant) {
        const { kind, point, ordinal } = node.quadrant;
        await store.put(["quadrant-" + kind, point], node.id, signal);
        if (kind === "label") await store.put(["quadrant-label-order", ordinal], node.id, signal);
        else await store.put(["quadrant-mark-order", ordinal], node.id, signal);
      }
      if (node.structure)
        await store.put(
          ["structure-members", node.groupId ?? "", node.structure.ordinal],
          { kind: "node", id: node.id },
          signal,
        );
      if (node.timing)
        await store.put(
          node.timing.kind === "task" || node.timing.kind === "milestone"
            ? ["gantt-task-order", node.timing.parent!, node.timing.ordinal!]
            : node.timing.kind === "sample"
              ? ["gantt-sample-order", node.timing.parent!, node.timing.time!]
              : node.timing.kind === "interval"
                ? ["timing-interval-order", node.timing.parent!, node.timing.ordinal!]
                : ["timing-constraint-order", node.timing.ordinal!],
          node.id,
          signal,
        );
      if (
        !node.event &&
        !node.fishbone &&
        !node.gmatrix &&
        !node.gauge &&
        !node.quadrant &&
        !node.structure &&
        !node.timing
      )
        await store.put(
          node.groupId ? ["group-node", node.groupId, measure.ordinal] : ["free-node", measure.ordinal],
          node.id,
          signal,
        );
    } else if (kind === "group") {
      const id = record.attributes.get("data-dg-group")!;
      const gmatrix = diagramGmatrixRecord((name: string) => record.attributes.get(name));
      const slot = record.attributes.get("data-dg-quadrant-slot");
      const timing = diagramTimingRecord((name: string) => record.attributes.get(name)) as
        DiagramTiming | undefined;
      const structure = record.attributes.has("data-dg-structure-container")
        ? {
            parent: record.attributes.get("data-dg-structure-parent") ?? undefined,
            ordinal: Number(record.attributes.get("data-dg-structure-ordinal")),
          }
        : undefined;
      await store.put(
        ["group", id],
        {
          id,
          measure,
          ...(gmatrix ? { gmatrix } : {}),
          ...(slot ? { quadrant: { slot } } : {}),
          ...(structure ? { structure } : {}),
          ...(timing ? { timing } : {}),
        },
        signal,
      );
      if (slot) await store.put(["quadrant-caption", slot], id, signal);
      if (timing) {
        if (timing.kind === "axis") await store.put(["timing-axis"], id, signal);
        else if (timing.kind === "time-plot") await store.put(["timing-time-plot"], id, signal);
        else if (
          timing.kind === "bar" ||
          timing.kind === "band" ||
          timing.kind === "summary" ||
          timing.kind === "counter-plot" ||
          timing.kind === "task-key"
        )
          await store.put(["timing-" + timing.kind, timing.point!], id, signal);
        else await store.put(["timing-" + timing.kind + "-order", timing.ordinal!], id, signal);
      }
      if (structure) {
        await store.put(["structure-group-reverse", -structure.ordinal], id, signal);
        await store.put(
          ["structure-members", structure.parent ?? "", structure.ordinal],
          { kind: "group", id },
          signal,
        );
      }
      await store.put(["group-order", measure.ordinal], id, signal);
      if (gmatrix?.kind === "matrix")
        await store.put(["gm-flow", gmatrix.flow!], { kind: "matrix", id }, signal);
    } else {
      await store.put(["label", measure.id], measure, signal);
      await store.put(["label-order", measure.ordinal], measure.id, signal);
    }
  }

  async edge(record: DiagramNativeRecord, signal: AbortSignal): Promise<void> {
    const decoded = diagramEdgeRecord((name: string) => record.attributes.get(name)),
      ordinal = this.counts.edge++,
      edge: DiagramInputEdge = {
        ...decoded,
        ordinal,
        kind: decoded.kind as DiagramEdgeStyle["kind"],
        native: { key: record.node.key, ...(record.range ? { range: record.range } : {}) },
      };
    await this.writeEdge(edge, signal);
  }

  async writeEdge(edge: DiagramInputEdge, signal: AbortSignal): Promise<void> {
    await this.workspace.put(["edge", edge.ordinal], edge, signal);
    await this.workspace.put(["edge-id", edge.id], edge.ordinal, signal);
    await this.workspace.put(["outgoing", edge.source, edge.ordinal], edge.target, signal);
  }

  async nativeEdge(edge: Omit<DiagramInputEdge, "ordinal">, signal: AbortSignal): Promise<void> {
    await this.writeEdge({ ...edge, ordinal: this.counts.edge++ }, signal);
  }

  async close(
    source: DiagramRecordSource,
    formatting: Pick<
      DiagramInputHeader,
      "profile" | "domain" | "direction" | "availableWidth" | "viewportHeight" | "gantt" | "targets"
    >,
    signal: AbortSignal,
  ): Promise<DiagramInputReference> {
    return this.seal(source.figure.component!.records!, formatting, signal);
  }

  async seal(
    expected: DiagramInputCounts,
    formatting: Pick<
      DiagramInputHeader,
      "profile" | "domain" | "direction" | "availableWidth" | "viewportHeight" | "gantt" | "targets"
    >,
    signal: AbortSignal,
  ): Promise<DiagramInputReference> {
    for (const kind of ["node", "group", "label", "edge"] as const)
      if (expected[kind] !== this.counts[kind]) throw Error("图形布局输入与领域记录不完整");
    await this.workspace.put(
      ["header"],
      { ...this.reference, ...formatting, counts: this.counts } satisfies DiagramInputHeader,
      signal,
    );
    await this.workspace.flush(signal);
    const records = this.workspace.snapshot();
    return records ? { ...this.reference, records } : this.reference;
  }

  async header(signal: AbortSignal): Promise<DiagramInputHeader> {
    const value = await this.workspace.read<DiagramInputHeader>(["header"], signal);
    if (
      !value ||
      value.version !== 1 ||
      value.kind !== this.reference.kind ||
      value.namespace !== this.reference.namespace ||
      value.document !== this.reference.document ||
      value.figure !== this.reference.figure
    )
      throw Error("图形布局工作记录尚未关闭或属于其它代际");
    return value;
  }

  /** Ordered domain runs share fixed storage batches, including a producer's
   * reverse author order. No layout adapter constructs an all-record map. */
  async *ordered<T>(
    order: string | (string | number)[],
    table: string,
    signal: AbortSignal,
  ): AsyncGenerator<T> {
    let batch: string[] = [];
    const read = async () => {
      const values = await this.workspace.readMany<T>(
        batch.map((id) => [table, id]),
        signal,
      );
      batch = [];
      return values.map((value) => {
        if (!value) throw Error("图形布局领域记录缺失");
        return value;
      });
    };
    for await (const { value } of this.workspace.entries<string>(
      typeof order === "string" ? [order] : order,
      signal,
    )) {
      batch.push(value);
      if (batch.length === 32) yield* await read();
    }
    if (batch.length) yield* await read();
  }

  release(): Promise<void> {
    return this.workspace.release();
  }
}
