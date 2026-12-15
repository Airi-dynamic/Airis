import { relationLabelStem, segmentBounds } from "../../../shared/figures/relation-label-layout.mjs";
import {
  FigureSpatialPages,
  type FigureBox,
  type FigureSpatialSnapshot,
} from "../../figures/figure-spatial-pages";
import type { DiagramBox, DiagramPoint } from "../layout/diagram-layout-types";
import type { DiagramNativeReference } from "./diagram-record-source";

export type DiagramEdgeStyle = {
  id: string;
  ordinal: number;
  source: string;
  target: string;
  kind: "normal" | "emphasis" | "weak" | "bidirectional";
  hot?: boolean;
  noArrow?: boolean;
  decorative?: boolean;
  attributes?: { color?: string };
  native?: DiagramNativeReference;
  gauge?: { kind: string; key: string; position?: number; start?: number; end?: number };
};
export type DiagramEdgePaint = DiagramEdgeStyle & {
  points: DiagramPoint[];
  label?: DiagramBox;
  labelRoute?: DiagramPoint[];
};

export class DiagramEdgeScene {
  private constructor(private pages: FigureSpatialPages<DiagramEdgePaint>) {}
  get identity(): string {
    return this.pages.identity;
  }
  snapshot(): FigureSpatialSnapshot {
    return this.pages.snapshot();
  }
  static restore(value: FigureSpatialSnapshot): DiagramEdgeScene {
    return new DiagramEdgeScene(FigureSpatialPages.restore<DiagramEdgePaint>(value));
  }
  static async build(
    edges: Iterable<DiagramEdgePaint> | AsyncIterable<DiagramEdgePaint>,
    signal: AbortSignal,
    bounds: FigureBox,
    workspace?: string,
  ): Promise<DiagramEdgeScene> {
    const rows = async function* () {
      for await (const edge of edges) {
        if (edge.points.length < 2) continue;
        const boxes = function* (): Generator<FigureBox> {
          for (let at = 1; at < edge.points.length; at++) {
            const a = edge.points[at - 1],
              b = edge.points[at];
            yield {
              x: Math.min(a.x, b.x),
              y: Math.min(a.y, b.y),
              width: Math.abs(a.x - b.x),
              height: Math.abs(a.y - b.y),
            };
          }
          if (edge.label) {
            yield edge.label;
            const stem = relationLabelStem(edge.labelRoute ?? edge.points, edge.label);
            if (stem.length === 2) yield segmentBounds(stem);
          }
        };
        yield { value: edge, boxes: boxes() };
      }
    };
    return new DiagramEdgeScene(await FigureSpatialPages.build(rows(), signal, bounds, workspace));
  }
  range(box: DiagramBox, signal: AbortSignal) {
    return this.pages.range(box, signal);
  }
}
