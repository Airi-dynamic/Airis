import { randomUUID } from "../../../shared/random-uuid.mjs";
import { logicalNodeAddress } from "../../../shared/logical/logical-document.mjs";
import { LogicalStateStore } from "../../logical/state/logical-state-store";
import { DiagramEdgeScene } from "./diagram-edge-scene";
import { DiagramMemberScene, type DiagramMemberSnapshot } from "./diagram-member-scene";
import type { FigureSpatialSnapshot } from "../../figures/figure-spatial-pages";
import { diagramEnvironmentMatches } from "../layout/diagram-font-environment";

export type DiagramFrame = {
  environment: string;
  input: string | null;
  width: number;
  height: number;
  layout?: string;
  edges: DiagramEdgeScene;
  members: DiagramMemberScene;
  source?: "retained" | "stored";
  fonts?: string;
};
type StoredFrame = Omit<DiagramFrame, "edges" | "members" | "source"> & {
  edges: FigureSpatialSnapshot;
  members: DiagramMemberSnapshot;
};
type FrameState = { version: 1; kind: "diagram-frames"; owner: string; frames: StoredFrame[] };
// Font identities and readiness epochs belong to this actual runtime. This
// path shares immutable CAS pages without claiming cross-runtime font equality.
const owner = randomUUID();

/** The reader's existing paged cache owns two small geometry root records per
 * component. No native nodes, complete model, or growing visited-frame table
 * is retained in memory. Derived writes do not advance interaction history. */
export class DiagramFrameStore {
  private key: string;
  private state: LogicalStateStore;
  private pending?: DiagramFrame;
  private writing?: Promise<void>;
  constructor(document: string, figure: string) {
    this.state = new LogicalStateStore(`diagram-frames/1:${owner}:${document}`);
    this.key = logicalNodeAddress("diagram-frames", figure);
  }
  async read(
    environment: string,
    input: string | null,
    signal: AbortSignal,
    fonts?: string,
  ): Promise<DiagramFrame | undefined> {
    const state = (await this.state.read([this.key], signal)).get(this.key) as FrameState | undefined;
    if (state?.version !== 1 || state.kind !== "diagram-frames" || state.owner !== owner) return;
    const frame = state.frames.find(
      (entry) =>
        entry.input === input &&
        diagramEnvironmentMatches(entry.environment, environment, entry.fonts, fonts),
    );
    if (!frame && new URL(location.href).searchParams.has("reader-timing")) {
      const current = JSON.parse(environment);
      console.debug(
        "[diagram timing] stored-frame-miss",
        JSON.stringify({
          candidates: state.frames.map((entry) => {
            const prior = JSON.parse(entry.environment),
              before = JSON.parse(prior[20] ?? "null"),
              after = JSON.parse(current[20] ?? "null");
            const authorBefore = before?.[2] ? JSON.parse(before[2]) : [],
              authorAfter = after?.[2] ? JSON.parse(after[2]) : [];
            return {
              input: entry.input === input,
              environmentFields: prior.flatMap((value: unknown, index: number) =>
                value === current[index] ? [] : [index],
              ),
              cssFields: before?.flatMap((value: unknown, index: number) =>
                value === after?.[index] ? [] : [index],
              ),
              authorFields: authorBefore.map((source: unknown[], at: number) =>
                source.flatMap((value, field) =>
                  JSON.stringify(value) === JSON.stringify(authorAfter[at]?.[field]) ? [] : [field],
                ),
              ),
              metrics: authorBefore.map((source: unknown[], at: number) =>
                JSON.stringify(source[4]) === JSON.stringify(authorAfter[at]?.[4])
                  ? null
                  : [source[4], authorAfter[at]?.[4]],
              ),
            };
          }),
        }),
      );
    }
    if (!frame) return;
    return {
      ...frame,
      environment,
      edges: DiagramEdgeScene.restore(frame.edges),
      members: DiagramMemberScene.restore(frame.members),
      source: "stored",
    };
  }
  save(frame: DiagramFrame): Promise<void> {
    this.pending = frame;
    if (!this.writing) {
      const job = (async () => {
        while (this.pending) {
          const next = this.pending;
          this.pending = undefined;
          const signal = new AbortController().signal,
            before = (await this.state.read([this.key], signal)).get(this.key) as FrameState | undefined,
            stored: StoredFrame = {
              environment: next.environment,
              input: next.input,
              ...(next.fonts ? { fonts: next.fonts } : {}),
              width: next.width,
              height: next.height,
              ...(next.layout ? { layout: next.layout } : {}),
              edges: next.edges.snapshot(),
              members: next.members.snapshotReference(),
            },
            retained =
              before?.version === 1 && before.kind === "diagram-frames" && before.owner === owner
                ? before.frames
                    .filter(
                      (entry) =>
                        entry.input !== stored.input ||
                        !diagramEnvironmentMatches(
                          entry.environment,
                          stored.environment,
                          entry.fonts,
                          stored.fonts,
                        ),
                    )
                    .slice(0, 1)
                : [],
            value: FrameState = { version: 1, kind: "diagram-frames", owner, frames: [stored, ...retained] };
          if (JSON.stringify(value) !== JSON.stringify(before))
            await this.state.edit(this.key, value, signal);
        }
      })().finally(() => {
        if (this.writing === job) this.writing = undefined;
      });
      this.writing = job;
    }
    return this.writing;
  }
}
