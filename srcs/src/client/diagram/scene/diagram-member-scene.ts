import {
  FigureSpatialPages,
  type FigureBox,
  type FigureSpatialSnapshot,
} from "../../figures/figure-spatial-pages";
import { LogicalStateStore } from "../../logical/state/logical-state-store";
import type { LogicalDocumentInterval } from "../../logical/logical-document";
import type { DiagramBox, DiagramPoint } from "../layout/diagram-layout-types";

export type DiagramMemberPaint = {
  kind: "node" | "group" | "label";
  id: string;
  key: string;
  box: FigureBox;
  ordinal: number;
  focusFrom: number;
  focusCount: number;
  maxWidth?: string;
  signature?: string;
  /** `shift` slides a title right of its native inset, clear of entering routes. */
  titleInset?: { x: number; y: number; shift?: number };
  range?: LogicalDocumentInterval;
  outlineOnly?: true;
  suppressed?: true;
  /** An interface bank port faces its object from outside, anchored at its right edge. */
  interfaceEnd?: true;
};
/** Routes entering a group cross its title band; the title slides right to
 * the first gap they leave, and keeps its place when no gap fits. Returns the
 * title's x inset within the group. */
export function routeClearTitleX(
  group: DiagramBox,
  title: DiagramBox,
  routes: readonly (readonly DiagramPoint[])[],
  labels: readonly DiagramBox[],
): number {
  const top = group.y + title.y,
    bottom = top + title.height,
    blocked: [number, number][] = [];
  const block = (from: number, to: number, low: number, high: number) => {
    if (high >= top && low <= bottom) blocked.push([from - group.x - 8, to - group.x + 8]);
  };
  for (const points of routes)
    for (let at = 1; at < points.length; at++) {
      const a = points[at - 1]!,
        b = points[at]!;
      block(Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y));
    }
  for (const label of labels) block(label.x, label.x + label.width, label.y, label.y + label.height);
  blocked.sort((a, b) => a[0] - b[0]);
  let x = title.x;
  for (const [from, to] of blocked) if (from < x + title.width && to > x) x = to;
  return x + title.width + title.x <= group.width ? x : title.x;
}
export type DiagramMemberSnapshot = {
  pages: FigureSpatialSnapshot;
  addresses: string;
};
/** Address and spatial lookup share one immutable geometry generation. The
 * address tree stores ordinals rather than duplicating native member records.
 * Tabs may share canonical pages while retaining independent interaction. */
export class DiagramMemberScene {
  private constructor(
    private pages: FigureSpatialPages<DiagramMemberPaint>,
    private addresses: LogicalStateStore,
    private snapshot: string,
  ) {}
  snapshotReference(): DiagramMemberSnapshot {
    return { pages: this.pages.snapshot(), addresses: this.snapshot };
  }
  static restore(value: DiagramMemberSnapshot): DiagramMemberScene {
    const pages = FigureSpatialPages.restore<DiagramMemberPaint>(value.pages);
    return new DiagramMemberScene(
      pages,
      new LogicalStateStore("diagram-members/1:" + pages.identity),
      value.addresses,
    );
  }
  static async build(
    input: AsyncIterable<DiagramMemberPaint>,
    signal: AbortSignal,
    bounds: FigureBox,
    workspace?: string,
  ) {
    const rows = async function* () {
      for await (const value of input) {
        const box = value.box,
          stroke = 2,
          // A transparent semantic enclosure paints only its border. Its
          // logical rectangle remains intact for address lookup, while the
          // camera queries its actual ink instead of every containing box.
          boxes = value.suppressed
            ? []
            : value.outlineOnly
              ? [
                  { ...box, height: Math.min(stroke, box.height) },
                  {
                    ...box,
                    y: box.y + Math.max(0, box.height - stroke),
                    height: Math.min(stroke, box.height),
                  },
                  { ...box, width: Math.min(stroke, box.width) },
                  { ...box, x: box.x + Math.max(0, box.width - stroke), width: Math.min(stroke, box.width) },
                ]
              : [box];
        yield { value, boxes, extent: value.focusCount };
      }
    };
    const pages = await FigureSpatialPages.build(rows(), signal, bounds, workspace),
      addresses = new LogicalStateStore("diagram-members/1:" + pages.identity);
    let snapshot = await addresses.reference(signal);
    if (!snapshot) {
      const entries = async function* (): AsyncGenerator<[string, number]> {
        for await (const row of pages.all(signal)) yield [row.value.key, row.ordinal];
      };
      const prepared = await addresses.prepare(entries(), signal);
      try {
        snapshot = await prepared.commit(signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
        // Concurrent builders publish the same complete mapping for this
        // geometry identity. A snapshot is never a partially written index.
        snapshot = await addresses.reference(signal);
        if (!snapshot) throw error;
      }
    }
    return new DiagramMemberScene(pages, addresses, snapshot);
  }
  all(signal: AbortSignal) {
    return this.pages.all(signal);
  }
  range(box: FigureBox, signal: AbortSignal) {
    return this.pages.range(box, signal);
  }
  get focusCount(): number {
    return this.pages.extent;
  }
  async focusAt(position: number, signal: AbortSignal) {
    const row = await this.pages.locate(position, signal);
    return { member: row.value, offset: row.offset };
  }
  async get(key: string, signal: AbortSignal): Promise<DiagramMemberPaint | null> {
    const ordinal = (await this.addresses.read([key], signal, this.snapshot)).get(key);
    if (ordinal === undefined) return null;
    if (!Number.isSafeInteger(ordinal) || (ordinal as number) < 0) throw Error("图形成员位置无效");
    const member = await this.pages.get(ordinal as number, signal);
    if (member.key !== key) throw Error("图形成员与当前几何版本不一致");
    return member;
  }
}
