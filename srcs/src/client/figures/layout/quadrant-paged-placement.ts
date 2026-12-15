import { randomUUID } from "../../../shared/random-uuid.mjs";
import type { AnalyticIR } from "../../../../compiler/kernel/analytic";
import {
  createFigureScene,
  quadrantPlacement,
  finishAnalyticScene,
} from "../../../shared/figures/analytic-layout.mjs";
import { intersects } from "../../../shared/figures/figure-geometry.mjs";
import { FigureSpatialPages, type FigureBox } from "../figure-spatial-pages";
import { FigureSpatialForest } from "../figure-spatial-forest";
import { LogicalStateWorkspace } from "../../logical/state/logical-state-store";

type Cluster = FigureBox & { ordinal: number; count: number };

/** Consume the common exact placement plan with paged occupancy and cluster
 * identities. This compatibility renderer still returns its complete native
 * scene; it no longer keeps a second marks/occupied/cluster model to query. */
export async function layoutQuadrantPaged(
  model: AnalyticIR,
  options: Parameters<typeof createFigureScene>[0],
  signal: AbortSignal,
) {
  const scene = createFigureScene(options),
    plan = quadrantPlacement(scene, model),
    store = new LogicalStateWorkspace("staging-work:" + randomUUID());
  let obstacles: FigureSpatialPages<FigureBox> | undefined,
    frontier: FigureBox[] = [],
    placed: FigureSpatialForest,
    clusters: FigureSpatialForest<Cluster>,
    count = 0,
    spilled = false,
    answer;
  const counts = new Map<number, Cluster>();
  const spillCounts = async () => {
    spilled = true;
    for (const [ordinal, value] of counts) await store.put(["quadrant-cluster", ordinal], value, signal);
    counts.clear();
  };
  try {
    for (let next = plan.next(); !next.done; next = plan.next(answer)) {
      signal.throwIfAborted();
      const query = next.value;
      answer = undefined;
      if (query.kind === "init") {
        const boxes = function* () {
            yield* query.fixed;
            yield* query.marks;
          },
          cursor = boxes();
        let next = cursor.next();
        while (!next.done && frontier.length < 64) {
          frontier.push(next.value);
          next = cursor.next();
        }
        if (!next.done) {
          const first = next.value,
            rows = async function* () {
              for (const value of frontier) yield { value, boxes: [value] };
              yield { value: first, boxes: [first] };
              for (const value of cursor) yield { value, boxes: [value] };
            };
          obstacles = await FigureSpatialPages.build(rows(), signal, query.bounds, store.namespace);
          frontier = [];
        }
        placed = new FigureSpatialForest(query.bounds, store.namespace);
        clusters = new FigureSpatialForest(query.bounds, store.namespace);
      } else if (query.kind === "clear") {
        const boxes = query.candidates as FigureBox[],
          blocked = obstacles
            ? await obstacles.intersectsBoundsMany(
                boxes.map((box, at) =>
                  query.allowed[at]
                    ? {
                        x: box.x - 8,
                        y: box.y - 8,
                        width: box.width + 16,
                        height: box.height + 16,
                      }
                    : null,
                ),
                signal,
                (mark, at) => intersects(mark, boxes[at], 8),
              )
            : boxes.map((box, at) => query.allowed[at] && frontier.some((mark) => intersects(mark, box, 8)));
        blocked.forEach((value, at) => {
          blocked[at] = value || !query.allowed[at];
        });
        await placed!.block(boxes, blocked, signal, 8);
        answer = blocked.map((value) => !value);
      } else if (query.kind === "append") await placed!.append(query.box, signal);
      else if (query.kind === "cluster") {
        let first: Cluster | undefined;
        for await (const candidate of clusters!.range(
          {
            x: query.x - 32,
            y: query.y - 32,
            width: 64,
            height: 64,
          },
          signal,
        ))
          if (
            Math.hypot(candidate.x - query.x, candidate.y - query.y) < 32 &&
            (!first || candidate.ordinal < first.ordinal)
          )
            first = candidate;
        if (first) {
          const prior =
              counts.get(first.ordinal) ??
              (await store.read<Cluster>(["quadrant-cluster", first.ordinal], signal))!,
            next = { ...prior, count: prior.count + 1 };
          if (counts.has(first.ordinal)) counts.set(first.ordinal, next);
          else await store.put(["quadrant-cluster", first.ordinal], next, signal);
        } else {
          const cluster: Cluster = {
            x: query.x,
            y: query.y,
            width: 0,
            height: 0,
            ordinal: count++,
            count: 1,
          };
          await clusters!.append(cluster, signal);
          if (counts.size === 64) await spillCounts();
          counts.set(cluster.ordinal, cluster);
        }
      } else {
        if (spilled)
          for await (const { value } of store.entries<Cluster>(["quadrant-cluster"], signal))
            query.emit(value);
        for (const value of counts.values()) query.emit(value);
      }
    }
    signal.throwIfAborted();
    return finishAnalyticScene(scene);
  } finally {
    if (spilled) await store.release();
  }
}
