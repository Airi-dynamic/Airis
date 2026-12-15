import { logicalNodeAddress } from "../../../shared/logical/logical-document.mjs";
import type { LogicalComponentState } from "../../logical/state/logical-component-state";

export type DiagramViewMode = "readable" | "fit" | "actual" | "manual";
export type DiagramLogicalView = {
  version: 1;
  kind: "diagram-view";
  mode: DiagramViewMode;
  scale: number;
  /** Proven by the native presentation owner, never inferred from the anchor. */
  baseline?: boolean;
  anchor: { key: string; x: number; y: number };
  relations?: number;
};

export const diagramViewAddressPrefix = '["diagram-view",';
export const diagramViewAddressLimit = diagramViewAddressPrefix + "~";

/** Old snapshots without a presentation proof remain non-baseline. A named
 * state entry is not generally a camera, and a camera is not always at its baseline. */
export function isBaselineDiagramView(key: string, value: unknown): boolean {
  if (!/^\["diagram-view","[a-f0-9]{64}"\]$/u.test(key) || !value || typeof value !== "object") return false;
  const view = value as DiagramLogicalView;
  return (
    view.version === 1 &&
    view.kind === "diagram-view" &&
    view.baseline === true &&
    view.mode === "readable" &&
    view.scale === 1 &&
    (view.relations === undefined || view.relations === 0) &&
    !!view.anchor &&
    /^[a-f0-9]{64}$/u.test(view.anchor.key) &&
    Number.isFinite(view.anchor.x) &&
    Number.isFinite(view.anchor.y)
  );
}

/** One active write and one newer choice, independent of native DOM. Storage
 * latency cannot accumulate a queue of retired elements or every pan frame.
 * The reader owns the paged head and history snapshots; this owner holds only
 * this active component's latest scalar choice. */
export class DiagramViewStore {
  private key: string;
  private pending?: DiagramLogicalView;
  private writing?: Promise<void>;
  private saved = "";
  constructor(
    figure: string,
    private state: LogicalComponentState,
  ) {
    this.key = logicalNodeAddress("diagram-view", figure);
  }
  async read(signal: AbortSignal): Promise<DiagramLogicalView | undefined> {
    const value = (await this.state.read([this.key], signal)).get(this.key) as DiagramLogicalView | undefined;
    signal.throwIfAborted();
    if (
      !value ||
      value.version !== 1 ||
      value.kind !== "diagram-view" ||
      !["readable", "fit", "actual", "manual"].includes(value.mode) ||
      !Number.isFinite(value.scale) ||
      value.scale <= 0 ||
      value.scale > 2 ||
      !value.anchor ||
      !/^[a-f0-9]{64}$/u.test(value.anchor.key) ||
      !Number.isFinite(value.anchor.x) ||
      !Number.isFinite(value.anchor.y) ||
      (value.relations !== undefined && (!Number.isSafeInteger(value.relations) || value.relations < 0))
    )
      return;
    this.saved = JSON.stringify(value);
    return value;
  }
  save(value: DiagramLogicalView): Promise<void> {
    this.pending = value;
    if (!this.writing) {
      const job = (async () => {
        while (this.pending) {
          const next = this.pending;
          this.pending = undefined;
          const serialized = JSON.stringify(next);
          if (serialized === this.saved) continue;
          await this.state.edit(this.key, next);
          this.saved = serialized;
        }
      })().finally(() => {
        if (this.writing === job) this.writing = undefined;
      });
      this.writing = job;
    }
    return this.writing;
  }
}
