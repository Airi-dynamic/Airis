import { randomUUID } from "../../../shared/random-uuid.mjs";
import { LogicalStateStore, type LogicalStateView } from "../../logical/state/logical-state-store";
import type { DslInspectionRecord } from "./dsl-inspection-model";
import type { LogicalVisibilityReference } from "../../logical/state/logical-visibility";

export type DslInspectionProfile = { id: string; name: string; createdAt: number; copiedFrom?: string };
export type HiddenDslInspection = Pick<DslInspectionRecord, "key" | "type" | "address"> & {
  changedAt: number;
};
export type DslInspectionSnapshot = {
  reference: string | null;
  empty: boolean;
  hidden(
    records: Iterable<Pick<DslInspectionRecord, "key" | "type">>,
    signal: AbortSignal,
  ): Promise<Set<string>>;
  changes(
    previous: DslInspectionSnapshot | undefined,
    signal: AbortSignal,
  ): AsyncGenerator<Pick<HiddenDslInspection, "key" | "type"> & { hidden: boolean }>;
};
const snapshotViews = new WeakMap<DslInspectionSnapshot, LogicalStateView>();
export type DslInspectionProjection = {
  progress: string | null;
  visibility: LogicalVisibilityReference;
};
const hiddenKey = (record: Pick<DslInspectionRecord, "key" | "type">) => `${record.type}:${record.key}`;

/** Permanent decisions and the profile picker use paged immutable state.
 * Each private profile owns a head; continuing another tab forks its snapshot,
 * and never replaces the other Agent's future decisions. */
export class DslInspectionProgress {
  private state: LogicalStateStore;
  private profiles: LogicalStateStore;
  private projections: LogicalStateStore;
  private namespace: string;
  private revisionValue = 0;
  get revision() {
    return this.revisionValue;
  }
  constructor(
    readonly dataset: string,
    readonly id: string,
    private reservation?: () => void,
  ) {
    this.namespace = `dsl-inspection/v1:${dataset}:${id}:hidden`;
    this.state = new LogicalStateStore(this.namespace);
    this.profiles = new LogicalStateStore(`dsl-inspection/v1:${dataset}:profiles`);
    this.projections = new LogicalStateStore(`dsl-inspection/v1:${dataset}:${id}:projections`);
  }
  /** Leaving a profile retains its durable head, but no live writer lease. */
  release() {
    this.reservation?.();
    this.reservation = undefined;
  }
  async profile(signal: AbortSignal): Promise<DslInspectionProfile | null> {
    return ((await this.profiles.read([this.id], signal)).get(this.id) as DslInspectionProfile) ?? null;
  }
  async register(name: string, signal: AbortSignal, copiedFrom?: string) {
    const previous = await this.profile(signal),
      profile: DslInspectionProfile = {
        id: this.id,
        name,
        createdAt: previous?.createdAt ?? Date.now(),
        ...(copiedFrom ? { copiedFrom } : previous?.copiedFrom ? { copiedFrom: previous.copiedFrom } : {}),
      };
    await this.profiles.edit(this.id, profile, signal);
    return profile;
  }
  async profilePage(
    signal: AbortSignal,
    after?: string,
    limit = 24,
  ): Promise<{ records: DslInspectionProfile[]; next: string | null }> {
    const page = await this.profiles.range({ gte: "", after, limit }, signal);
    return {
      records: page.entries.map(([, value]: [string, unknown]) => value as DslInspectionProfile),
      next: page.next,
    };
  }
  async fork(source: DslInspectionProgress, signal: AbortSignal) {
    if (source.dataset !== this.dataset) throw Error("检查记录属于另一份集合");
    await this.state.adopt(await source.state.reference(signal), source.namespace, signal);
    this.revisionValue++;
  }
  /** One reader preparation can keep all window lookups on this immutable
   * root, even if a later inspection decision publishes another head. */
  reference(signal: AbortSignal) {
    return this.state.reference(signal);
  }
  /** One committed projection keeps this view. A later single-block decision
   * compares immutable radix paths, without re-reading the complete catalogue
   * or all earlier hidden records. A profile fork may share these same pages. */
  async capture(signal: AbortSignal, saved?: string | null): Promise<DslInspectionSnapshot> {
    const { reference, empty } = await this.state.readSnapshot(signal, saved),
      view = await this.state.view(signal, reference);
    const snapshot: DslInspectionSnapshot = {
      reference,
      empty,
      hidden: async (records, signal) => {
        const rows = Array.from(records),
          values = await view.read(rows.map(hiddenKey), signal);
        return new Set(
          rows.filter((record) => values.get(hiddenKey(record)) !== undefined).map((record) => record.key),
        );
      },
      changes: async function* (previous, signal) {
        const before = previous ? snapshotViews.get(previous) : undefined;
        if (previous && !before) throw Error("检查进度比较缺少固定快照");
        for await (const change of view.changes(before, signal)) {
          if ((change.before !== undefined) === (change.after !== undefined)) continue;
          const record = (change.after ?? change.before) as HiddenDslInspection;
          yield { key: record.key, type: record.type, hidden: change.after !== undefined };
        }
      },
    };
    snapshotViews.set(snapshot, view);
    return Object.freeze(snapshot);
  }
  /** Derived masks use the existing paged state store. A scope remembers one
   * fixed decision head and visibility root, never a serialized hidden table. */
  async projection(key: string, signal: AbortSignal): Promise<DslInspectionProjection | undefined> {
    const value = (await this.projections.read([key], signal)).get(key);
    // Inline authenticated pages own their original JSON bytes. The generic
    // state index canonicalizes object fields, so preserve this small receipt
    // as text. Earlier object-shaped derived caches are disposable; rebuild
    // them from the public member base and the durable decisions instead.
    return typeof value === "string" ? (JSON.parse(value) as DslInspectionProjection) : undefined;
  }
  async rememberProjection(key: string, value: DslInspectionProjection, signal: AbortSignal) {
    await this.projections.edit(key, JSON.stringify(value), signal);
  }
  async hidden(
    records: Iterable<Pick<DslInspectionRecord, "key" | "type">>,
    signal: AbortSignal,
    snapshot?: string | null,
  ) {
    const rows = Array.from(records),
      values = await this.state.read(rows.map(hiddenKey), signal, snapshot);
    return new Map(rows.map((record) => [record.key, values.get(hiddenKey(record)) !== undefined]));
  }
  async hide(record: Pick<DslInspectionRecord, "key" | "type" | "address">, signal: AbortSignal) {
    const value: HiddenDslInspection = {
      key: record.key,
      type: record.type,
      address: record.address,
      changedAt: Date.now(),
    };
    await this.state.edit(hiddenKey(record), value, signal);
    this.revisionValue++;
  }
  async restore(record: Pick<DslInspectionRecord, "key" | "type">, signal: AbortSignal) {
    await this.state.remove(hiddenKey(record), signal);
    this.revisionValue++;
  }
  async trashPage(
    signal: AbortSignal,
    { type, after, limit = 24 }: { type?: string; after?: string; limit?: number } = {},
  ): Promise<{ records: HiddenDslInspection[]; next: string | null }> {
    const page = await this.state.range(
      { gte: type ? type + ":" : "", ...(type ? { lt: type + ";" } : {}), after, limit },
      signal,
    );
    return {
      records: page.entries.map(([, value]: [string, unknown]) => value as HiddenDslInspection),
      next: page.next,
    };
  }
}

async function reservePrivateProfile(name: string, signal: AbortSignal): Promise<(() => void) | null> {
  if (!navigator.locks) return null;
  return new Promise<(() => void) | null>((resolve, reject) => {
    void navigator.locks
      .request(name, { ifAvailable: true }, async (lock) => {
        if (signal.aborted || !lock) {
          resolve(null);
          return;
        }
        await new Promise<void>((release) => {
          const close = () => {
            signal.removeEventListener("abort", close);
            release();
          };
          signal.addEventListener("abort", close, { once: true });
          resolve(close);
        });
      })
      .catch(reject);
  });
}

/** Web Locks make duplicated tabs independent too, without an active-Agent
 * table or polling timer. On platforms without this capability a continuation
 * always forks the saved snapshot, retaining the old permanent record. */
export async function openPrivateDslInspection(dataset: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const storage = "airi-dsl-inspection:" + dataset,
    saved = sessionStorage.getItem(storage);
  let id = saved ?? randomUUID(),
    copiedFrom: string | undefined,
    reservation = await reservePrivateProfile("airi-dsl-inspection:" + dataset + ":" + id, signal);
  if (!reservation) {
    copiedFrom = saved ?? undefined;
    id = randomUUID();
    reservation = await reservePrivateProfile("airi-dsl-inspection:" + dataset + ":" + id, signal);
  }
  try {
    signal.throwIfAborted();
    const progress = new DslInspectionProgress(dataset, id, reservation ?? undefined);
    if (copiedFrom) await progress.fork(new DslInspectionProgress(dataset, copiedFrom), signal);
    const prior = await progress.profile(signal);
    if (!prior) await progress.register("检查 " + id.slice(0, 8), signal, copiedFrom);
    sessionStorage.setItem(storage, id);
    return progress;
  } catch (error) {
    reservation?.();
    throw error;
  }
}

/** Continuing another record creates a new head. The previous permanent
 * record remains in the paged picker instead of being overwritten. */
export async function forkPrivateDslInspection(source: DslInspectionProgress, signal: AbortSignal) {
  signal.throwIfAborted();
  const id = randomUUID(),
    reservation = await reservePrivateProfile("airi-dsl-inspection:" + source.dataset + ":" + id, signal);
  try {
    const progress = new DslInspectionProgress(source.dataset, id, reservation ?? undefined);
    await progress.fork(source, signal);
    const profile = await source.profile(signal);
    await progress.register((profile?.name ?? "检查") + " · 副本", signal, source.id);
    signal.throwIfAborted();
    sessionStorage.setItem("airi-dsl-inspection:" + source.dataset, progress.id);
    return progress;
  } catch (error) {
    reservation?.();
    throw error;
  }
}
