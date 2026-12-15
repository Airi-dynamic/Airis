export type DiagramPoint = { x: number; y: number };
export type DiagramBox = DiagramPoint & {
  width: number;
  height: number;
  /** A table-like group may paint a full row while its label owns one column. */
  labelWidth?: number;
  leader?: DiagramPoint[];
  timeSpan?: {
    left: number;
    width: number;
    valuesWidth?: number;
    hidden?: boolean;
    clippedStart?: boolean;
    clippedEnd?: boolean;
  };
};
export type DiagramNodeMeasure = { id: string; width: number; height: number };
export type DiagramLabelMeasure = { id: string; width: number; height: number };
export type DiagramLayoutSpec = {
  profile: "statechart" | "topology";
  direction: "down" | "right";
  nodes: Array<{ id: string; groupId?: string | null; boundary?: "start" | "end" }>;
  groups: Array<{ id: string; nodeIds: string[] }>;
  edges: Array<{ id: string; source: string; target: string; label?: string }>;
};
export type DiagramLayoutRequest = {
  type: "layout";
  requestId: number;
  layoutRuntime?: string;
  spec: DiagramLayoutSpec;
  nodes: DiagramNodeMeasure[];
  labels: DiagramLabelMeasure[];
  groupLabels: Array<{ id: string } & DiagramBox>;
  availableWidth?: number;
};
export type DiagramLayoutResult = {
  layout?: { kind: "partitioned"; tasks: number; reused: number; maxNodes: number; maxEdges: number };
  width: number;
  height: number;
  nodes: Array<DiagramNodeMeasure & DiagramPoint>;
  groups: Array<{ id: string } & DiagramBox>;
  edges: Array<{ id: string; points: DiagramPoint[]; label?: DiagramBox }>;
};
