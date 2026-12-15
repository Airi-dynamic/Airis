import { createReaderTaskBudget } from "../virtual/cooperative-yield";
import type { LogicalDocument, LogicalLayoutRecord } from "./logical-document";
import {
  isLogicalRangeRef,
  LogicalRange,
  type LogicalRangePage,
  type LogicalRangeRef,
} from "./logical-range";
import { replaceLogicalRangeRows, maskLogicalRangeBatch } from "../../shared/logical/logical-range.mjs";
import type { LogicalVisibility } from "./state/logical-visibility";
import { uniformLogicalUnitWriter } from "./logical-range-build";
import {
  readLogicalStatePage,
  withLogicalStatePages,
  logicalDerivedPagesDurable,
} from "./state/logical-state-store";

type Geometry = { key: string };
type VisibilityMask = { from: number; to: number; hidden: boolean };
export type LogicalGeometryMeasurement = {
  document: string;
  layout: string;
  geometry: string;
  configuration: string;
  unknown: LogicalRangeRef;
  /** Configuration-independent hidden rows remain known zero on restoration. */
  mask?: LogicalRangeRef;
};
export type LogicalRangePrecision = { localExact: boolean; positionExact: boolean; totalExact: boolean };
export type LogicalLayoutRow = LogicalLayoutRecord & { ordinal: number; top: number; height: number };
export type LogicalMapRow = {
  group: number;
  from: number;
  to: number;
  top: number;
  height: number;
};
export const LOGICAL_MAP_ROWS = 32;

/** A paged, additive layout projection. Only the current query path and
 * requested rows are resident. Corrections atomically install a complete in-memory candidate; bounded
 * derived pages persist afterwards. Durable checkpoints omit pending roots. */
export class LogicalGeometry {
  private range: LogicalRange<Geometry>;
  private writes: Promise<unknown> = Promise.resolve();
  private unknown?: LogicalRange<null>;
  private measurementMask?: LogicalRange<null>;
  private configuration = "";
  revision = 0;
  constructor(readonly source: LogicalDocument) {
    const range = source.geometry(readLogicalStatePage<Geometry>);
    if (!source.layout || !range) throw Error("逻辑文档缺少排版目录");
    this.range = range;
  }
  get total(): number {
    return this.range.root.extent;
  }
  snapshot(): LogicalRangeRef {
    return this.range.root;
  }
  durableSnapshot(): LogicalRangeRef | undefined {
    return logicalDerivedPagesDurable() ? this.range.root : undefined;
  }
  directory(): LogicalRange<Geometry> {
    return this.range.revised(this.range.root);
  }
  fork(): LogicalGeometry {
    const next = new LogicalGeometry(this.source);
    next.range = this.range.revised(this.range.root);
    next.unknown = this.unknown;
    next.measurementMask = this.measurementMask;
    next.configuration = this.configuration;
    return next;
  }
  commit(prepared: LogicalGeometry): void {
    if (prepared.source !== this.source) throw Error("阅读几何属于其他文档");
    this.range = prepared.range;
    this.unknown = prepared.unknown;
    this.measurementMask = prepared.measurementMask;
    this.configuration = prepared.configuration;
    this.revision++;
  }
  async restore(root: unknown, signal: AbortSignal, directory = this.range): Promise<void> {
    await this.writes;
    signal.throwIfAborted();
    if (!isLogicalRangeRef(root) || root.count !== this.source.manifest.geometry!.count)
      throw Error("阅读几何快照属于不同的排版目录");
    const next = directory.revised(root);
    await next.page(root, signal);
    signal.throwIfAborted();
    if (this.range.root.digest !== root.digest) {
      this.unknown = undefined;
      this.measurementMask = undefined;
      this.configuration = "";
    }
    this.range = next;
    this.revision++;
  }
  private async record(
    ordinal: number,
    top: number,
    height: number,
    signal: AbortSignal,
    key: string,
  ): Promise<LogicalLayoutRow> {
    const value = await this.source.layout!.get(ordinal, signal);
    if (value.key !== key) throw Error("逻辑几何与排版单元不一致");
    return { ...value, ordinal, top, height };
  }
  async at(position: number, signal: AbortSignal): Promise<LogicalLayoutRow | null> {
    const range = this.range;
    if (!range.root.extent) return null;
    const end = range.root.extent,
      sample = Math.max(0, Math.min(end - Math.max(Number.MIN_VALUE, end * Number.EPSILON), position)),
      row = await range.locate(sample, signal);
    return this.record(row.ordinal, row.start, row.extent, signal, row.value.key);
  }
  async *between(
    from: number,
    to: number,
    signal: AbortSignal,
    reverse = false,
  ): AsyncGenerator<LogicalLayoutRow> {
    const range = this.range;
    if (!range.root.extent || from >= to || to < 0 || from > this.total) return;
    const pending: Promise<LogicalLayoutRow>[] = [];
    for await (const row of range.byExtent(from, to, signal, reverse)) {
      const value = this.record(row.ordinal, row.start, row.extent, signal, row.value.key);
      // Geometry already selected these nearby visible ordinals. Read their
      // small immutable layout descriptors together; a cold leaf must not
      // serialize every subsequent row before the reader can choose a unit.
      // No component body or hidden geometry subtree joins this frontier.
      void value.catch(() => {});
      pending.push(value);
      if (pending.length === 4) {
        for (const value of pending) yield await value;
        pending.length = 0;
      }
    }
    for (const value of pending) yield await value;
  }
  async location(flow: number, signal: AbortSignal): Promise<LogicalLayoutRow> {
    const layout = await this.source.layout!.locate(flow, signal);
    return this.locationOf(this.source, layout.ordinal, layout.value, signal);
  }
  /** A measured boundary already identifies its last row. Read only the next
   * visible native sibling needed for margin collapse, skipping folded
   * subtrees by their aggregate instead of preparing a spatial batch. */
  async after(ordinal: number, signal: AbortSignal): Promise<LogicalLayoutRow | null> {
    const range = this.range;
    const visit = async (
      ref: LogicalRangeRef,
      first: number,
      top: number,
    ): Promise<LogicalLayoutRow | null> => {
      signal.throwIfAborted();
      if (!ref.extent || first + ref.count <= ordinal + 1) return null;
      const page = await range.page(ref, signal);
      if (page.children) {
        for (const child of page.children) {
          const next = await visit(child, first, top);
          if (next) return next;
          first += child.count;
          top += child.extent;
        }
      } else if (page.rows)
        for (const row of page.rows) {
          if (first > ordinal && row.extent)
            return this.record(first, top, row.extent, signal, row.value.key);
          first++;
          top += row.extent;
        }
      return null;
    };
    return visit(range.root, 0, 0);
  }
  /** A selected layout row already owns its authenticated source coordinates.
   * Resolve only its current geometry, including zero-height visibility masks. */
  async locationOf(
    source: LogicalDocument,
    ordinal: number,
    value: LogicalLayoutRecord,
    signal: AbortSignal,
  ): Promise<LogicalLayoutRow> {
    if (source !== this.source) throw Error("阅读几何属于其他文档");
    const range = this.range;
    for await (const row of range.range(ordinal, ordinal + 1, signal)) {
      if (value.key !== row.value.key) throw Error("逻辑几何与排版单元不一致");
      return { ...value, ordinal: row.ordinal, top: row.start, height: row.extent };
    }
    throw Error("逻辑正文没有几何位置");
  }
  /** Fold masks already identify suppressed ordinal subtrees. Text consumers
   * can omit the same authenticated interval without walking DOM ancestors. */
  async hiddenEnd(flow: number, signal: AbortSignal): Promise<number | null> {
    const layout = this.source.layout!,
      target = await layout.locate(flow, signal),
      end = await this.hiddenEndOrdinal(target.ordinal, signal);
    return end === null ? null : layout.prefix(end, signal);
  }
  /** An authenticated mask suppresses content, unlike an ordinary zero advance.
   * Native preparation already owns layout ordinals and can skip this same
   * folded body without locating its source coordinates again. */
  async hiddenEndOrdinal(target: number, signal: AbortSignal): Promise<number | null> {
    const range = this.range;
    let reference = range.root,
      ordinal = 0;
    for (;;) {
      const page = await range.page(reference, signal);
      if (page.source) return ordinal + reference.count;
      if (!page.children) return null;
      let next: LogicalRangeRef | undefined;
      for (const child of page.children) {
        if (target < ordinal + child.count) {
          next = child;
          break;
        }
        ordinal += child.count;
      }
      if (!next) throw Error("逻辑显隐位置不存在");
      reference = next;
    }
  }
  async measure(from: number, to: number, signal: AbortSignal): Promise<number> {
    if (from === to) return 0;
    const total = this.source.manifest.flow!.count,
      ordinal = async (flow: number) => {
        if (flow === total) return this.range.root.count;
        const row = await this.source.layout!.locate(flow, signal);
        // A structural edge may intersect an inline formatting context.
        // That context is one indivisible row in this first adapter.
        return row.ordinal;
      };
    return this.range.extent(await ordinal(from), await ordinal(to), signal);
  }
  /** Native flow measurement already owns both layout row ordinals. Do not
   * reopen their source-coordinate paths to sum the same geometric interval. */
  measureRows(from: number, to: number, signal: AbortSignal): Promise<number> {
    return this.range.extent(from, to, signal);
  }
  /** Map chunks use stable layout ordinals, not physical transport shards or
   * a full-document row table. Each chunk owns a finite run of layout records. */
  async mapRow(group: number, signal: AbortSignal): Promise<LogicalMapRow | null> {
    const range = this.range,
      from = group * LOGICAL_MAP_ROWS,
      to = Math.min(range.root.count, from + LOGICAL_MAP_ROWS);
    let first: { ordinal: number; start: number } | undefined,
      end = 0,
      last = 0;
    for await (const row of range.range(from, to, signal)) {
      if (!row.extent) continue;
      first ??= row;
      last = row.ordinal;
      end = row.start + row.extent;
    }
    if (!first) return null;
    const begin = await this.source.layout!.get(first.ordinal, signal),
      finish = last === first.ordinal ? begin : await this.source.layout!.get(last, signal);
    return { group, from: begin.from, to: finish.to, top: first.start, height: end - first.start };
  }
  async *mapRows(from: number, to: number, signal: AbortSignal): AsyncGenerator<LogicalMapRow> {
    const range = this.range;
    let previous = -1;
    for await (const row of range.byExtent(from, to, signal)) {
      const group = Math.floor(row.ordinal / LOGICAL_MAP_ROWS);
      if (group === previous) continue;
      previous = group;
      const chunk = await this.mapRow(group, signal);
      if (chunk) yield chunk;
    }
  }
  /** Current in-memory observation. Background cache persistence does not
   * change this identity or invalidate a staged measurement. */
  measurement(): LogicalGeometryMeasurement | null {
    return this.unknown
      ? {
          document: this.source.manifest.root,
          layout: this.source.manifest.layout!.digest,
          geometry: this.range.root.digest,
          configuration: this.configuration,
          unknown: this.unknown.root,
          ...(this.measurementMask ? { mask: this.measurementMask.root } : {}),
        }
      : null;
  }
  /** Only complete durable references may escape the current reader lifetime. */
  durableMeasurement(): LogicalGeometryMeasurement | null {
    return logicalDerivedPagesDurable() ? this.measurement() : null;
  }
  /** A cached layout may restore its observation proof only with the same
   * document, geometry and reader configuration. Callers still own complete
   * font/environment validation; a configuration string is not that proof. */
  async adoptMeasurement(
    proof: LogicalGeometryMeasurement,
    configuration: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (
      proof.document !== this.source.manifest.root ||
      proof.layout !== this.source.manifest.layout!.digest ||
      proof.geometry !== this.range.root.digest ||
      proof.configuration !== configuration ||
      proof.unknown.count !== this.range.root.count ||
      (proof.mask && proof.mask.count !== this.range.root.count)
    )
      return false;
    const unknown = this.uncertainty(proof.unknown),
      mask = proof.mask ? this.uncertainty(proof.mask) : undefined;
    await Promise.all([unknown.page(proof.unknown, signal), mask?.page(proof.mask!, signal)]);
    signal.throwIfAborted();
    if (this.range.root.digest !== proof.geometry) return false;
    this.unknown = unknown;
    this.measurementMask = mask;
    this.configuration = configuration;
    this.revision++;
    return true;
  }
  totalExact(configuration: string): boolean {
    const unknown =
      configuration === this.configuration ? (this.unknown ?? this.measurementMask) : this.measurementMask;
    return this.range.root.count === 0 || unknown?.root.extent === 0;
  }
  async precision(
    from: number,
    to: number,
    configuration: string,
    signal: AbortSignal,
  ): Promise<LogicalRangePrecision> {
    const layout = this.source.layout!,
      total = this.source.manifest.flow!.count,
      start = from === total ? layout.root.count : (await layout.locate(from, signal)).ordinal,
      end =
        from === to
          ? start
          : to === total
            ? layout.root.count
            : (await layout.locate(to - 1, signal)).ordinal + 1;
    const unknown =
      this.configuration === configuration ? (this.unknown ?? this.measurementMask) : this.measurementMask;
    if (!unknown)
      return { localExact: from === to, positionExact: start === 0, totalExact: layout.root.count === 0 };
    const before = await unknown.prefix(start, signal),
      after = await unknown.prefix(end, signal);
    return {
      localExact: before === after,
      positionExact: before === 0,
      totalExact: unknown.root.extent === 0,
    };
  }
  private uncertainty(root: LogicalRangeRef) {
    return new LogicalRange<null>(root, document.baseURI, undefined, undefined, readLogicalStatePage<null>);
  }
  correct(
    changes: Iterable<{ ordinal: number; height: number }>,
    signal: AbortSignal,
    measured?: Iterable<number>,
    configuration = this.configuration,
    uncertain: Iterable<number> = [],
  ): Promise<void> {
    const edits = [...changes].map(({ ordinal, height }) => ({ ordinal, extent: Math.max(0, height) })),
      confirmed = [...new Set(measured ?? edits.map((edit) => edit.ordinal))]
        .map((ordinal) => ({
          ordinal,
          extent: 0,
        }))
        .concat([...new Set(uncertain)].map((ordinal) => ({ ordinal, extent: 1 })));
    const run = async () => {
      signal.throwIfAborted();
      const before = this.range,
        known = this.configuration === configuration ? this.unknown : undefined,
        result = await withLogicalStatePages(
          signal,
          async (pages) => {
            const uniform = uniformLogicalUnitWriter((page) => pages.write(page), signal),
              original =
                known?.root ?? this.measurementMask?.root ?? (await uniform(before.root.count, true)),
              uncertainty = known ?? this.uncertainty(original),
              unknown = await replaceLogicalRangeRows(
                original,
                confirmed,
                async (ref: LogicalRangeRef) =>
                  (await pages.read<null>(ref)) ?? uncertainty.page(ref, signal),
                (page: LogicalRangePage<null>) => pages.write(page),
                signal,
              ),
              root = await replaceLogicalRangeRows(
                before.root,
                edits,
                async (ref: LogicalRangeRef) => (await pages.read<Geometry>(ref)) ?? before.page(ref, signal),
                (page: LogicalRangePage<Geometry>) => pages.write(page),
                signal,
              );
            return { root, unknown };
          },
          { derived: true },
        );
      signal.throwIfAborted();
      this.range = before.revised(result.root);
      this.unknown = this.uncertainty(result.unknown);
      this.configuration = configuration;
      this.revision++;
    };
    const pending = this.writes.then(run, run);
    this.writes = pending.catch(() => {});
    return pending;
  }
  publicProjection(mask: string) {
    const members = this.source.sourceMembers?.reference;
    if (!members) return;
    const pair = Object.values(members.intersections ?? {}).find(([body]) => body.digest === mask);
    if (pair) return { body: pair[0], geometry: pair[1] };
    const selection =
      members.coverageLayout?.digest === mask
        ? { root: members.coverageLayout, coverageGeometry: members.coverageGeometry }
        : Object.values(members.selections ?? {}).find((value) => value.root.digest === mask);
    const geometry = selection?.coverageGeometry;
    if (
      selection &&
      geometry &&
      geometry.base === this.source.manifest.geometry?.digest &&
      geometry.mask === mask
    )
      return { body: selection.root, geometry: geometry.root };
  }
  project(next: LogicalVisibility, previous: LogicalVisibility, signal: AbortSignal): Promise<void> {
    if (next.source !== this.source || previous.source !== this.source)
      return Promise.reject(Error("阅读投影属于其他文档"));
    const run = async () => {
      const trace = new URL(location.href).searchParams.has("reader-timing"),
        started = trace ? performance.now() : 0;
      let branches = 0;
      const budget = createReaderTaskBudget(signal);
      const before = this.range;
      const prepared =
        before.root.digest === this.source.manifest.geometry?.digest
          ? this.publicProjection(next.reference.root.digest)?.geometry
          : undefined;
      // A measured root can retain the same heights/digest as its baseline.
      // Keep its uncertainty proof and edits on the ordinary incremental path.
      if (prepared && !this.unknown && !this.measurementMask) {
        if (prepared.count !== before.root.count) throw Error("覆盖几何与排版单元不一致");
        const projected = before.revised(prepared);
        await projected.page(prepared, signal);
        signal.throwIfAborted();
        this.range = projected;
        this.measurementMask = this.uncertainty(next.reference.root);
        this.unknown = this.measurementMask;
        this.revision++;
        if (trace)
          console.debug(
            "[logical reader] projection-geometry " +
              JSON.stringify({
                branches: 0,
                prepared: true,
                durationMs: performance.now() - started,
              }),
          );
        return;
      }
      // A private hide/restore normally changes only a few ordinal runs.
      // Stop after one batch plus lookahead; broad selection changes retain
      // the aggregate traversal below instead of revisiting it per batch.
      const changes: VisibilityMask[] = [];
      for await (const change of next.changes(previous, signal)) {
        changes.push({ from: change.from, to: change.to, hidden: !change.visible });
        if (changes.length > 32) break;
      }
      if (changes.length <= 32) {
        if (changes.length) {
          const result = await withLogicalStatePages(
            signal,
            async (pages) => {
              const project = <T>(range: LogicalRange<T>) =>
                maskLogicalRangeBatch(
                  range.root,
                  changes,
                  "reading-projection",
                  async (ref: LogicalRangeRef) => (await pages.read<T>(ref)) ?? range.page(ref, signal),
                  async (page: LogicalRangePage<T>) => {
                    const pause = budget();
                    if (pause) await pause;
                    return pages.write(page);
                  },
                  signal,
                );
              const uniform = uniformLogicalUnitWriter((page) => pages.write(page), signal),
                measurement =
                  this.measurementMask ?? this.uncertainty(await uniform(before.root.count, true)),
                root = await project(before),
                measurementMask = await project(measurement),
                unknown =
                  this.unknown && this.unknown.root.digest !== measurement.root.digest
                    ? await project(this.unknown)
                    : measurementMask;
              return { root, measurementMask, unknown };
            },
            { derived: true },
          );
          signal.throwIfAborted();
          this.range = before.revised(result.root);
          this.measurementMask = this.uncertainty(result.measurementMask);
          this.unknown = this.uncertainty(result.unknown);
          this.revision++;
        }
        if (trace)
          console.debug(
            "[logical reader] projection-geometry " +
              JSON.stringify({
                incremental: true,
                changes: changes.length,
                durationMs: performance.now() - started,
              }),
          );
        return;
      }
      const result = await withLogicalStatePages(
        signal,
        async (pages) => {
          const measurement = this.measurementMask;
          const project = async <T>(range: LogicalRange<T>) => {
            const read = async (ref: LogicalRangeRef) =>
              (await pages.read<T>(ref)) ?? range.page(ref, signal);
            const write = async (page: LogicalRangePage<T>) => {
              const pause = budget();
              if (pause) await pause;
              return pages.write(page);
            };
            const visit = async (
              ref: LogicalRangeRef,
              from: number,
              force = false,
            ): Promise<LogicalRangeRef> => {
              const pause = budget();
              if (pause) await pause;
              signal.throwIfAborted();
              branches++;
              const to = from + ref.count;
              const visible = await next.count(from, to, signal);
              const old = force ? -1 : await previous.count(from, to, signal);
              if (!force && (visible === 0 || visible === ref.count) && visible === old) return ref;
              if (visible === 0 || visible === ref.count)
                return maskLogicalRangeBatch(
                  ref,
                  [{ from: 0, to: ref.count, hidden: visible === 0 }],
                  "reading-projection",
                  read,
                  write,
                  signal,
                );
              const page = await read(ref);
              if (page.source) {
                if (page.mask === "reading-projection") return visit(page.source, from, true);
                const source = await visit(page.source, from, force);
                return source === page.source ? ref : write({ ...page, source });
              }
              const children: LogicalRangeRef[] = [];
              if (page.children) {
                for (const child of page.children) {
                  children.push(await visit(child, from, force));
                  from += child.count;
                }
                if (children.every((child, at) => child === page.children![at])) return ref;
              } else if (page.rows) {
                const changes: VisibilityMask[] = [];
                for await (const run of next.layoutRuns(from, to, signal))
                  changes.push({ from: run.from - from, to: run.to - from, hidden: !run.visible });
                return maskLogicalRangeBatch(ref, changes, "reading-projection", read, write, signal);
              } else throw Error("选择视图缺少几何范围");
              return write({
                version: 1,
                kind: "logical-range",
                count: ref.count,
                extent: children.reduce((sum, child) => sum + child.extent, 0),
                children,
              });
            };
            return visit(range.root, 0);
          };
          return {
            root: await project(before),
            // Before any measurement, every visible unit is unknown. The
            // authenticated selection already is that exact 0/1 directory.
            measurementMask: measurement ? await project(measurement) : next.reference.root,
          };
        },
        { derived: true },
      );
      signal.throwIfAborted();
      this.range = before.revised(result.root);
      this.measurementMask = this.uncertainty(result.measurementMask);
      this.unknown = this.measurementMask;
      this.revision++;
      if (trace)
        console.debug(
          "[logical reader] projection-geometry " +
            JSON.stringify({ branches, durationMs: performance.now() - started }),
        );
    };
    const pending = this.writes.then(run, run);
    this.writes = pending.catch(() => {});
    return pending;
  }
  /** The caller owns one bounded mutation batch. Geometry and its hidden-row
   * observation proof become durable together before either root is exposed. */
  private async mask(changes: VisibilityMask[], key: string, signal: AbortSignal): Promise<void> {
    const before = this.range,
      result = await withLogicalStatePages(
        signal,
        async (pages) => {
          const uniform = uniformLogicalUnitWriter((page) => pages.write(page), signal),
            baseline = this.measurementMask?.root ?? (await uniform(before.root.count, true)),
            baselineRange = this.measurementMask ?? this.uncertainty(baseline);
          const root = await maskLogicalRangeBatch(
              before.root,
              changes,
              key,
              async (ref: LogicalRangeRef) => (await pages.read<Geometry>(ref)) ?? before.page(ref, signal),
              (page: LogicalRangePage<Geometry>) => pages.write(page),
              signal,
            ),
            measurementMask = await maskLogicalRangeBatch(
              baseline,
              changes,
              key,
              async (ref: LogicalRangeRef) =>
                (await pages.read<null>(ref)) ?? baselineRange.page(ref, signal),
              (page: LogicalRangePage<null>) => pages.write(page),
              signal,
            );
          return { root, measurementMask };
        },
        { derived: true },
      );
    signal.throwIfAborted();
    this.range = before.revised(result.root);
    // The mask only proves hidden rows have zero advance. Equal CSS/fonts
    // cannot certify old visible advances after a disclosure: neighbouring
    // margins and ancestor sizing may depend on that state. Prepared rows
    // will be observed again; issued matching profiles can restore a proof.
    this.unknown = this.uncertainty(result.measurementMask);
    this.measurementMask = this.uncertainty(result.measurementMask);
    this.revision++;
  }
  visibility(from: number, to: number, key: string, open: boolean, signal: AbortSignal): Promise<void> {
    const run = async () => {
      const layout = this.source.layout!,
        start =
          from === this.source.manifest.flow!.count
            ? layout.root.count
            : await (async () => {
                const row = await layout.locate(from, signal);
                // Hiding a component's interior does not hide its atomic
                // article row (including the disclosure/header). Preparation
                // measures the remaining native shell in that same row.
                return row.ordinal + (from > row.value.from ? 1 : 0);
              })(),
        end =
          to === this.source.manifest.flow!.count
            ? layout.root.count
            : (await layout.locate(to, signal)).ordinal;
      // Even a disclosure inside one atomic row invalidates visible measures.
      // An empty mask batch resets those observations to the hidden-row proof.
      await this.mask(start < end ? [{ from: start, to: end, hidden: !open }] : [], key, signal);
    };
    const pending = this.writes.then(run, run);
    this.writes = pending.catch(() => {});
    return pending;
  }
}
