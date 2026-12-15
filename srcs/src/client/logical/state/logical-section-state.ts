import { logicalNodeAddress } from "../../../shared/logical/logical-document.mjs";
import type { LogicalVisibility } from "./logical-visibility";
import type { LogicalDocument } from "../logical-document";
import type { LogicalStateStore, LogicalStateView } from "./logical-state-store";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

export type LogicalSectionFold = { folded: boolean; manual: boolean; filteredEmpty?: boolean };
export type LogicalSectionBinding = { key: string; initial: boolean };
type Fold = { hidden: boolean; open?: boolean; manual?: boolean };

/** The outline consumes the article's immutable disclosure state. It keeps no
 * second mutable head or all-ever-toggled section table. Snapshot differences
 * skip shared authenticated subtrees; current rows read only their own bodies. */
export class LogicalSectionState {
  readonly identity: string;
  private saved?: LogicalStateView;
  constructor(
    private source: LogicalDocument,
    private store: LogicalStateStore,
    private reference: string | null,
    namespace: string,
    readonly visibility?: LogicalVisibility,
  ) {
    this.identity = JSON.stringify([source.manifest.root, namespace, reference]);
  }
  async authorDefault(signal: AbortSignal): Promise<boolean> {
    if ((await this.store.readSnapshot(signal, this.reference)).empty) return true;
    // The shared state also contains Contexts and component inputs. Only
    // actual Section overrides can revoke the outline's author baseline.
    for await (const change of this.changes(undefined, signal))
      if (change.folded !== change.initial) return false;
    signal.throwIfAborted();
    return true;
  }
  private async view(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.saved) return this.saved;
    // Only completed immutable metadata is shared. An older projection's
    // cancelled capture must not poison its successor's comparison.
    const view = await this.store.view(signal, this.reference);
    signal.throwIfAborted();
    return (this.saved ??= view);
  }
  private fold(value: Fold | undefined, initial: boolean): LogicalSectionFold {
    return {
      folded: value ? value.hidden || value.open === false : initial,
      // Old snapshots did not distinguish a manual fold from a depth rule.
      manual: value?.manual ?? !!value?.hidden,
    };
  }
  async read(
    ids: Iterable<string>,
    signal: AbortSignal,
    compiled?: ReadonlyMap<string, LogicalSectionBinding | null>,
    { presentation = false } = {},
  ): Promise<Map<string, LogicalSectionFold>> {
    const requested = [...ids],
      unresolved = requested.filter((id) => !compiled?.has(id)),
      references = unresolved.length
        ? await this.source.addresses.getMany(
            unresolved.map((id) => logicalNodeAddress("id", `${id}-body`)),
            signal,
          )
        : new Map(),
      bodies = new Map<string, LogicalSectionBinding>(),
      budget = createReaderTaskBudget(signal);
    // New outline rows carry the native body's existing state key. Older
    // products still resolve it through their original document addresses.
    for (const id of requested) {
      const binding = compiled?.get(id);
      if (binding) bodies.set(id, binding);
    }
    for (let start = 0; start < unresolved.length; start += 4) {
      await Promise.all(
        unresolved.slice(start, start + 4).map(async (id) => {
          const reference = references.get(logicalNodeAddress("id", `${id}-body`));
          if (!reference) return;
          const node = await this.source.read(reference, signal),
            attributes = await this.source.attributes(node, signal);
          if (!attributes.some((row) => row.name === "data-section-body" && row.value === id))
            throw Error("章节目录与正文身份不一致");
          bodies.set(id, { key: node.key, initial: attributes.some((row) => row.name === "hidden") });
        }),
      );
      const pending = budget();
      if (pending) await pending;
    }
    const saved = await (
        await this.view(signal)
      ).read(
        [...bodies.values()].map((body) => body.key),
        signal,
      ),
      result = new Map<string, LogicalSectionFold>();
    for (const [id, body] of bodies)
      result.set(id, this.fold(saved.get(body.key) as Fold | undefined, body.initial));
    // Only visible outline controls need the body interval. Bulk fold
    // changes and ancestor lookups keep using the compact state keys.
    if (presentation && this.visibility?.filtered) {
      const visibility = this.visibility;
      for (const [id, body] of bodies) {
        const pause = budget();
        if (pause) await pause;
        if (!(await visibility.sectionHasContent(await this.source.node(body.key, signal), signal)))
          result.get(id)!.filteredEmpty = true;
      }
    }
    signal.throwIfAborted();
    return result;
  }
  async *changes(previous: LogicalSectionState | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    if (previous?.identity === this.identity) return;
    if (previous && previous.source.manifest.root !== this.source.manifest.root)
      throw new DOMException("章节开合属于不同文档版本", "AbortError");
    const [current, before] = await Promise.all([this.view(signal), previous?.view(signal)]);
    for await (const row of current.changes(before, signal)) {
      // Component camera/input addresses share this root, but are not nodes
      // whose disclosure state can mask an outline subtree.
      if (!/^[a-f0-9]{64}$/u.test(row.key)) continue;
      const node = await this.source.node(row.key, signal),
        attributes = await this.source.attributes(node, signal),
        id = attributes.find((attribute) => attribute.name === "data-section-body")?.value;
      if (!id) continue;
      const initial = attributes.some((attribute) => attribute.name === "hidden");
      yield { id, initial, ...this.fold(row.after as Fold | undefined, initial) };
    }
  }
}
