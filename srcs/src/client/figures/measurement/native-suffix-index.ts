import type { LogicalAddressIndex } from "../../logical/logical-addresses";
import { withLogicalStateIndex, logicalStateIndex } from "../../logical/state/logical-state-store";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { trailingRowLayout } from "../../../shared/trailing-alignment.mjs";

type Root = LogicalAddressIndex["root"] | null;
export type NativeSuffixFact = {
  group: string;
  primary: number;
  fields: (number | null)[];
  offset: number;
  stacked?: boolean;
  available?: number;
};
export type NativeSuffixTargets = { targets: (number | null)[] };
export type NativeSuffixRules = { gap: number; maxColumn: number };

function endOf(row: NativeSuffixFact, targets: (number | null)[], rules: NativeSuffixRules, layers: number) {
  if (row.stacked)
    return row.offset + Math.max(row.primary, ...row.fields.slice(0, layers).map((value) => value ?? 0));
  let end = row.offset + row.primary;
  for (let layer = 0; layer < layers; layer++) {
    const field = row.fields[layer];
    if (field === null || field === undefined) continue;
    const next = end + rules.gap,
      shared = targets[layer];
    if (next <= rules.maxColumn && typeof shared !== "number")
      throw Error("原生尾缀组摘要缺少已准备的列起点");
    end = (next <= rules.maxColumn ? shared! : next) + field;
  }
  return row.offset + trailingRowLayout({ ...row, fields: row.fields.slice(0, layers) }, end).width;
}

/** Numeric native measurements are paged once. Layer reductions read those
 * facts without retaining every row/group or repeating native DOM layout. */
export class NativeSuffixIndex {
  private rows: Root = null;
  private groups: Root = null;
  private layers = new Set<number>();
  private count = 0;
  constructor(
    private signal: AbortSignal,
    readonly rules: NativeSuffixRules,
  ) {}

  async append(rows: [string, NativeSuffixFact][]) {
    for (const [, row] of rows)
      row.fields.forEach((field, layer) => {
        if (field !== null) this.layers.add(layer);
      });
    this.count += rows.length;
    this.rows = await withLogicalStateIndex(
      this.signal,
      async (tree) => (await tree.apply(this.rows, rows)).root,
    );
  }

  async finish(): Promise<{ groups: Root; width: number; rows: number }> {
    const signal = this.signal,
      tree = logicalStateIndex(signal),
      budget = createReaderTaskBudget(signal);
    const facts = async function* (root: Root) {
      let after: string | undefined;
      for (;;) {
        const pause = budget();
        if (pause) await pause;
        const page = await tree.range(root, { gte: "", after, limit: 64 });
        if (page.entries.length) yield page.entries as [string, NativeSuffixFact][];
        if (!page.next) return;
        after = page.next;
      }
    };
    for (const layer of [...this.layers].sort((a, b) => a - b)) {
      for await (const batch of facts(this.rows)) {
        const groups = new Set<string>();
        for (const [, row] of batch)
          if (row.fields[layer] !== null && row.fields[layer] !== undefined) groups.add(row.group);
        if (!groups.size) continue;
        const known = await tree.getMany(this.groups, groups),
          changes = new Map<string, NativeSuffixTargets>();
        for (const [, row] of batch) {
          if (row.fields[layer] === null || row.fields[layer] === undefined) continue;
          const group = changes.get(row.group) ?? {
            targets: [...((known.get(row.group) as NativeSuffixTargets | undefined)?.targets ?? [])],
          };
          const next = endOf(row, group.targets, this.rules, layer) + this.rules.gap;
          if (next <= this.rules.maxColumn) {
            group.targets[layer] = Math.max(group.targets[layer] ?? 0, next);
            changes.set(row.group, group);
          }
        }
        if (changes.size)
          this.groups = await withLogicalStateIndex(
            signal,
            async (tree) => (await tree.apply(this.groups, [...changes])).root,
          );
      }
    }
    let width = 0;
    for await (const batch of facts(this.rows)) {
      const known = await tree.getMany(this.groups, new Set(batch.map(([, row]) => row.group)));
      for (const [, row] of batch)
        width = Math.max(
          width,
          endOf(
            row,
            (known.get(row.group) as NativeSuffixTargets | undefined)?.targets ?? [],
            this.rules,
            row.fields.length,
          ),
        );
    }
    signal.throwIfAborted();
    return { groups: this.groups, width, rows: this.count };
  }
}

export async function nativeSuffixTargets(root: Root, groups: Iterable<string>, signal: AbortSignal) {
  return (await logicalStateIndex(signal).getMany(root, groups)) as Map<string, NativeSuffixTargets>;
}
