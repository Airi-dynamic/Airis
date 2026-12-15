import type { AnnotatedText, AnnotationText, RelativeTextRange } from "./text.ts";
export type AnalyticKind = "gantt" | "quadrant" | "eventmodel" | "intervals" | "fishbone" | "structure";
interface FigureItem {
  readonly id: string;
  readonly label: AnnotatedText<"prose">;
  readonly annotations: AnnotationText<"prose", "prose">;
  readonly attributes: Readonly<Record<string, string>>;
  readonly origin: RelativeTextRange;
}
interface Task extends FigureItem {
  readonly type: "task" | "milestone";
  readonly start: number;
  readonly end: number;
  readonly after: readonly string[];
  readonly budget?: number;
}
interface Track extends FigureItem {
  readonly type: "track";
  readonly parent?: string;
}
interface Counter extends FigureItem {
  readonly type: "counter";
  readonly samples: readonly { readonly time: number; readonly value: number }[];
}
interface Point extends FigureItem {
  readonly type: "point";
  readonly x: number;
  readonly y: number;
}
interface EventNode extends FigureItem {
  readonly type: "trigger" | "command" | "event" | "view";
  readonly stage: number;
}
interface TimingObject extends FigureItem {
  readonly type: "object";
}
interface Interval extends FigureItem {
  readonly type: "interval";
  readonly parent: string;
  readonly start: number;
  readonly end: number;
  readonly startRaw: string;
  readonly endRaw: string;
}
interface Constraint extends FigureItem {
  readonly type: "constraint";
  readonly at: number;
  readonly until?: number;
}
interface Cause extends FigureItem {
  readonly type: "cause";
  readonly parent?: string;
}
interface StructureNode extends FigureItem {
  readonly type: "object" | "member" | "port";
  readonly parent?: string;
}
interface AnalyticEdge extends FigureItem {
  readonly source: string;
  readonly target: string;
  readonly arrow: "->" | "=>" | "-->" | "<->";
}
interface Nodes {
  gantt: Task | Track | Counter;
  quadrant: Point;
  eventmodel: EventNode;
  intervals: TimingObject | Interval | Constraint;
  fishbone: Cause;
  structure: StructureNode;
}
interface Configs {
  gantt: { readonly unit: "ms" | "s" | "date" };
  quadrant: {
    readonly "x-axis": string;
    readonly "y-axis": string;
    readonly "top-left"?: string;
    readonly "top-right"?: string;
    readonly "bottom-left"?: string;
    readonly "bottom-right"?: string;
  };
  eventmodel: Readonly<Record<string, never>>;
  intervals: { readonly unit: "ms" | "s" };
  fishbone: { readonly effect: string };
  structure: Readonly<Record<string, never>>;
}
/** Each fence owns a discriminated semantic model; JSON is only its transport. */
export interface AnalyticIR<D extends AnalyticKind = AnalyticKind> {
  readonly dialect: D;
  readonly version: 1;
  readonly coordinateSpace: "dsl-body";
  readonly title: string;
  readonly span: RelativeTextRange;
  readonly config: Configs[D];
  readonly nodes: readonly Nodes[D][];
  readonly edges: readonly (D extends "structure" | "eventmodel" ? AnalyticEdge : never)[];
}
