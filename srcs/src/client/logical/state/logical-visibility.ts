import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { logicalAddressFile } from "../../../shared/logical/logical-addresses.mjs";
import type { LogicalDocument, LogicalDocumentInterval, LogicalDocumentNode } from "../logical-document";
import { LogicalRange, type LogicalRangeRef } from "../logical-range";
import {
  readLogicalStatePage,
  withLogicalStatePages,
  logicalStateIndex,
  withLogicalStateIndex,
} from "./logical-state-store";
import type { LogicalAddressIndex } from "../logical-addresses";
import { logicalStateChanges } from "./logical-state-changes";
import { uniformLogicalUnitWriter as uniformWriter } from "../logical-range-build";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import type { LogicalSourceMemberOwnership } from "../body/logical-source-members";
import {
  nativeDisclosureHead,
  nativeStructureChildren,
  type NativeDisclosureHead,
} from "../../figures/layout/native-structure-source";

export type LogicalVisibilityReference = {
  document: string;
  layout: string;
  root: LogicalRangeRef;
  /** Unedited public selection from which private decisions were derived. */
  scope?: string;
  outline?: LogicalAddressIndex["root"] | null;
  outlineVisibility?: {
    rows: string;
    root: LogicalRangeRef;
    exclusions: LogicalAddressIndex["root"] | null;
  };
};
export type LogicalVisibilityChange = LogicalDocumentInterval & { visible: boolean };
export type LogicalMemberVisibilityChange = (
  { source: string; key: string } | { member: LogicalSourceMemberOwnership }
) & { visible: boolean };
type Cursor = { ref: LogicalRangeRef; count: number; visible?: boolean };
type Assignment = { start: number; end: number; visible: boolean };
/** A visibility bit per native layout unit, using the existing authenticated
 * range grammar and local CAS. Uniform subtrees share the same pages: opening
 * an unfiltered book takes a logarithmic frontier, not one row per unit. */
export class LogicalVisibility {
  private range: LogicalRange<null>;
  private constructor(
    readonly source: LogicalDocument,
    readonly reference: LogicalVisibilityReference,
  ) {
    if (
      reference.document !== source.manifest.root ||
      reference.layout !== source.manifest.layout?.digest ||
      reference.root.count !== source.layout?.root.count
    )
      throw Error("阅读投影与文档排版不属于同一版本");
    this.reference = Object.freeze({
      ...reference,
      root: Object.freeze({ ...reference.root }),
      ...(reference.outline ? { outline: Object.freeze({ ...reference.outline }) } : {}),
      ...(reference.outlineVisibility
        ? {
            outlineVisibility: Object.freeze({
              ...reference.outlineVisibility,
              root: Object.freeze({ ...reference.outlineVisibility.root }),
            }),
          }
        : {}),
    });
    this.range = new LogicalRange(
      this.reference.root,
      document.baseURI,
      undefined,
      undefined,
      readLogicalStatePage<null>,
    );
  }
  static async open(source: LogicalDocument, signal: AbortSignal, reference?: LogicalVisibilityReference) {
    if (!source.layout) throw Error("阅读投影缺少原生排版目录");
    if (!reference) {
      const root = await withLogicalStatePages(signal, (pages) =>
        uniformWriter((page) => pages.write(page), signal)(source.layout!.root.count, true),
      );
      reference = { document: source.manifest.root, layout: source.manifest.layout!.digest, root };
    }
    const result = new LogicalVisibility(source, reference);
    await result.range.page(reference.root, signal);
    return result;
  }
  get filtered(): boolean {
    return this.reference.root.extent !== this.reference.root.count;
  }
  get identity(): string {
    return JSON.stringify([this.reference.root.digest, this.reference.outline?.ref ?? null]);
  }
  /** Read the visibility of an already selected layout leaf as contiguous
   * ordinal runs, without resolving each row through two document prefixes. */
  async *layoutRuns(from: number, to: number, signal: AbortSignal) {
    const stack = [{ cursor: this.cursor(this.reference.root), from: 0 }],
      budget = createReaderTaskBudget(signal);
    let pending: LogicalVisibilityChange | undefined;
    while (stack.length) {
      const pause = budget();
      if (pause) await pause;
      const current = stack.pop()!,
        end = current.from + current.cursor.count;
      if (end <= from || current.from >= to) continue;
      if (current.cursor.visible === undefined) {
        const children = [current.cursor];
        await this.expand(children, signal);
        let offset = current.from;
        const ordered = children.reverse().map((cursor) => {
          const value = { cursor, from: offset };
          offset += cursor.count;
          return value;
        });
        for (let at = ordered.length - 1; at >= 0; at--) stack.push(ordered[at]);
        continue;
      }
      // A zero mask can borrow an arbitrary native directory behind it.
      // Its authenticated aggregate is false; those hidden source values
      // are not visibility leaves and must not be traversed as null bits.
      const start = Math.max(from, current.from),
        stop = Math.min(to, end),
        visible = current.cursor.visible;
      if (pending?.visible === visible) pending.to = stop;
      else {
        if (pending) yield pending;
        pending = { from: start, to: stop, visible };
      }
    }
    if (pending) yield pending;
  }
  /** Apply typed member decisions through their certified owned ranges. Only
   * one bounded batch is retained; independent descendants keep their own
   * decisions and Section masks affect only the Section's own outline row. */
  async editMembers(
    changes: AsyncIterable<LogicalMemberVisibilityChange> | Iterable<LogicalMemberVisibilityChange>,
    signal: AbortSignal,
  ): Promise<LogicalVisibility> {
    signal.throwIfAborted();
    const directory = this.source.sourceMembers;
    if (!directory) throw Error("当前文档没有认证的来源成员拥有目录");
    let next: LogicalVisibility | undefined;
    let batch: LogicalMemberVisibilityChange[] = [];
    const flush = async () => {
      const decisions = batch;
      batch = [];
      const requested = decisions.flatMap((decision) =>
          "member" in decision ? [] : [{ source: decision.source, key: decision.key }],
        ),
        found = await directory.getMany(requested, signal);
      let index = 0;
      const records = decisions.map((decision) => {
        // Existing frozen receipts remain owned by this directory. Only the
        // unresolved typed addresses enter one shared radix lookup frontier.
        const member = "member" in decision ? decision.member : found[index++];
        if (!member) throw Error("当前文档中没有该来源成员的拥有范围");
        return { member, visible: decision.visible };
      });
      signal.throwIfAborted();
      next = await (next ?? this).edit(
        (async function* () {
          for (const { member, visible } of records)
            for await (const range of directory.ranges(member, signal)) yield { ...range, visible };
        })(),
        signal,
      );
      next = await next.editOutline(
        (function* () {
          for (const { member, visible } of records) for (const id of member.outline) yield { id, visible };
        })(),
        signal,
      );
    };
    for await (const change of changes) {
      signal.throwIfAborted();
      batch.push(
        "member" in change
          ? { member: change.member, visible: change.visible }
          : { source: change.source, key: change.key, visible: change.visible },
      );
      if (batch.length === 32) await flush();
    }
    if (batch.length) await flush();
    signal.throwIfAborted();
    return next ?? this;
  }
  private cursor(ref: LogicalRangeRef): Cursor {
    if (!Number.isSafeInteger(ref.extent) || ref.extent > ref.count) throw Error("阅读显隐摘要无效");
    return {
      ref,
      count: ref.count,
      ...(ref.extent === 0 ? { visible: false } : ref.extent === ref.count ? { visible: true } : {}),
    };
  }
  private async expand(stack: Cursor[], signal: AbortSignal) {
    const current = stack.pop()!,
      page = await this.range.page(current.ref, signal);
    if (page.children)
      for (let at = page.children.length - 1; at >= 0; at--) stack.push(this.cursor(page.children[at]));
    else if (page.rows)
      for (let at = page.rows.length - 1; at >= 0; at--) {
        const row = page.rows[at];
        if (row.value !== null || (row.extent !== 0 && row.extent !== 1)) throw Error("阅读显隐单元无效");
        stack.push({ ref: current.ref, count: 1, visible: !!row.extent });
      }
    else throw Error("阅读显隐聚合与掩码不一致");
  }
  /** Shared immutable subtrees and uniform summaries are skipped. A one-block
   * decision does not enumerate the book or every earlier hidden decision. */
  async *changes(previous: LogicalVisibility, signal: AbortSignal): AsyncGenerator<LogicalVisibilityChange> {
    if (
      previous.source.manifest.root !== this.source.manifest.root ||
      previous.reference.layout !== this.reference.layout
    )
      throw Error("不能比较不同文档的阅读投影");
    const before = [previous.cursor(previous.reference.root)],
      after = [this.cursor(this.reference.root)],
      budget = createReaderTaskBudget(signal);
    let ordinal = 0,
      pending: LogicalVisibilityChange | undefined;
    while (before.length && after.length) {
      const pause = budget();
      if (pause) await pause;
      const left = before.at(-1)!,
        right = after.at(-1)!;
      if (
        left.count === right.count &&
        left.count === left.ref.count &&
        right.count === right.ref.count &&
        left.ref.digest === right.ref.digest
      ) {
        ordinal += left.count;
        before.pop();
        after.pop();
        continue;
      }
      if (left.visible === undefined || right.visible === undefined) {
        if (left.visible === undefined && (right.visible !== undefined || left.count >= right.count))
          await previous.expand(before, signal);
        else await this.expand(after, signal);
        continue;
      }
      const count = Math.min(left.count, right.count),
        from = ordinal;
      ordinal += count;
      left.count -= count;
      right.count -= count;
      if (!left.count) before.pop();
      if (!right.count) after.pop();
      if (left.visible === right.visible) continue;
      if (pending && pending.to === from && pending.visible === right.visible) pending.to = ordinal;
      else {
        if (pending) yield pending;
        pending = { from, to: ordinal, visible: right.visible };
      }
    }
    if (before.length || after.length || ordinal !== this.reference.root.count)
      throw Error("阅读投影长度不一致");
    if (pending) yield pending;
  }
  private async bounds(from: number, to: number, signal: AbortSignal) {
    const layout = this.source.layout!,
      flow = this.source.manifest.flow!.count,
      boundary = (position: number) =>
        position === flow
          ? Promise.resolve({ ordinal: layout.root.count, start: layout.root.extent })
          : layout.locate(position, signal),
      start = await boundary(from),
      end = from === to ? start : await boundary(to);
    // locate() already authenticated this exact aggregate prefix. Reading it
    // again does not provide another proof of the indivisible native boundary.
    if (start.start !== from || end.start !== to) throw Error("阅读投影拥有范围切开了原生排版单元");
    return { start: start.ordinal, end: end.ordinal };
  }
  /** A structural shell can live inside one complete native component. A
   * visibility query covers that component; it does not split or edit it. */
  private async coveringBounds(from: number, to: number, signal: AbortSignal) {
    const layout = this.source.layout!;
    return {
      start: (await layout.locate(from, signal)).ordinal,
      end:
        to === this.source.manifest.flow!.count
          ? layout.root.count
          : (await layout.locate(to - 1, signal)).ordinal + 1,
    };
  }
  async edit(
    changes: AsyncIterable<LogicalVisibilityChange> | Iterable<LogicalVisibilityChange>,
    signal: AbortSignal,
  ) {
    const bounds = this.bounds.bind(this);
    async function* assignments() {
      for await (const { from, to, visible } of changes)
        yield { ...(await bounds(from, to, signal)), visible };
    }
    return this.editLayout(assignments(), signal);
  }
  private async editLayout(changes: AsyncIterable<Assignment>, signal: AbortSignal) {
    const budget = createReaderTaskBudget(signal);
    let root = this.reference.root,
      batch: Assignment[] = [];
    const flush = async () => {
      const assignments = batch;
      batch = [];
      // Preserve caller order for overlapping edits. Only this bounded batch's
      // boundary coordinates are sorted; the last covering assignment wins.
      const boundaries = [...new Set(assignments.flatMap((row) => [row.start, row.end]))].sort(
          (a, b) => a - b,
        ),
        edits: Assignment[] = [];
      for (let at = 0; at + 1 < boundaries.length; at++) {
        const start = boundaries[at],
          end = boundaries[at + 1];
        for (let index = assignments.length - 1; index >= 0; index--) {
          const row = assignments[index];
          if (row.start > start || row.end < end) continue;
          const previous = edits.at(-1);
          if (previous?.end === start && previous.visible === row.visible) previous.end = end;
          else edits.push({ start, end, visible: row.visible });
          break;
        }
      }
      const before = this.range.revised(root);
      root = await withLogicalStatePages(signal, async (pages) => {
        const uniform = uniformWriter((page) => pages.write(page), signal);
        const assign = async (
          ref: LogicalRangeRef,
          ordinal: number,
          from: number,
          to: number,
        ): Promise<LogicalRangeRef> => {
          signal.throwIfAborted();
          const end = ordinal + ref.count;
          while (from < to && edits[from].end <= ordinal) from++;
          while (to > from && edits[to - 1].start >= end) to--;
          if (from === to) return ref;
          const first = edits[from];
          if (from + 1 === to) {
            if (ref.extent === (first.visible ? ref.count : 0)) return ref;
            if (first.start <= ordinal && end <= first.end) return uniform(ref.count, first.visible);
          }
          const page = (await pages.read<null>(ref)) ?? (await before.page(ref, signal));
          if (page.rows) {
            let cursor = from,
              changed = false;
            const rows = page.rows.map((row, at) => {
                const position = ordinal + at;
                while (cursor < to && edits[cursor].end <= position) cursor++;
                if (cursor === to || edits[cursor].start > position) return row;
                const extent = Number(edits[cursor].visible);
                if (extent === row.extent) return row;
                changed = true;
                return { value: null, extent };
              }),
              extent = rows.reduce((sum, row) => sum + row.extent, 0);
            if (!changed) return ref;
            return extent === 0 || extent === ref.count
              ? uniform(ref.count, !!extent)
              : pages.write({ ...page, extent, rows });
          }
          if (!page.children) throw Error("阅读显隐树不能包含外来掩码");
          const children: LogicalRangeRef[] = [];
          let changed = false;
          for (const child of page.children) {
            const next = await assign(child, ordinal, from, to);
            changed ||= next !== child;
            children.push(next);
            ordinal += child.count;
          }
          if (!changed) return ref;
          const extent = children.reduce((sum, child) => sum + child.extent, 0);
          return extent === 0 || extent === ref.count
            ? uniform(ref.count, !!extent)
            : pages.write({ ...page, extent, children });
        };
        return assign(root, 0, 0, edits.length);
      });
    };
    for await (const change of changes) {
      const pause = budget();
      if (pause) await pause;
      if (change.start >= change.end) continue;
      batch.push(change);
      if (batch.length === 32) await flush();
    }
    if (batch.length) await flush();
    signal.throwIfAborted();
    return new LogicalVisibility(this.source, { ...this.reference, root });
  }
  private publicIndexPage(signal: AbortSignal) {
    return async (digest: string) =>
      portableIndexCodec.utf8(await this.source.content(logicalAddressFile(digest), digest, signal));
  }
  async editOutline(
    changes: AsyncIterable<{ id: string; visible: boolean }> | Iterable<{ id: string; visible: boolean }>,
    signal: AbortSignal,
  ) {
    let root = this.reference.outline ?? null,
      batch: ([string] | [string, boolean])[] = [];
    const flush = async () => {
      const changes = batch;
      batch = [];
      root = await withLogicalStateIndex(
        signal,
        async (tree) => (await tree.apply(root, changes)).root,
        this.publicIndexPage(signal),
      );
    };
    for await (const change of changes) {
      batch.push(change.visible ? [change.id] : [change.id, true]);
      if (batch.length === 64) await flush();
    }
    if (batch.length) await flush();
    signal.throwIfAborted();
    return new LogicalVisibility(this.source, { ...this.reference, outline: root });
  }
  async hiddenOutline(ids: Iterable<string>, signal: AbortSignal): Promise<Set<string>> {
    const values = await logicalStateIndex(signal, this.publicIndexPage(signal)).getMany(
      this.reference.outline ?? null,
      ids,
    );
    return new Set([...values].filter(([, value]) => value !== undefined).map(([id]) => id));
  }
  async *outlineChanges(previous: LogicalVisibility | undefined, signal: AbortSignal) {
    if (previous && previous.source.manifest.root !== this.source.manifest.root)
      throw Error("章节投影属于其他文档");
    const tree = logicalStateIndex(signal, this.publicIndexPage(signal));
    for await (const row of logicalStateChanges(
      previous?.reference.outline ?? null,
      this.reference.outline ?? null,
      (digest) => tree.store.get(digest),
      signal,
    ))
      yield { id: row.key, hidden: row.after !== undefined };
  }
  /** Private decisions retain their fixed selection's certified ordinal base.
   * Comparing the two ID roots visits only that overlay's changed frontier. */
  async *outlineOverlayChanges(signal: AbortSignal, restore = false) {
    const tree = logicalStateIndex(signal, this.publicIndexPage(signal));
    for await (const row of logicalStateChanges(
      this.reference.outlineVisibility?.exclusions ?? null,
      this.reference.outline ?? null,
      (digest) => tree.store.get(digest),
      signal,
    ))
      yield { id: row.key, hidden: (restore ? row.before : row.after) !== undefined };
  }
  async count(from: number, to: number, signal: AbortSignal): Promise<number> {
    return (await this.range.prefix(to, signal)) - (await this.range.prefix(from, signal));
  }
  async visible(from: number, signal: AbortSignal): Promise<boolean> {
    const ordinal = (await this.source.layout!.locate(from, signal)).ordinal;
    for await (const row of this.range.range(ordinal, ordinal + 1, signal)) return row.extent > 0;
    throw Error("阅读投影没有目标位置");
  }

  /** On first use, join the ordered controls with the selection's bit runs.
   * A nested label only survives if its body has a real visible row. Thus
   * the last such row decides every closing ancestor, even when several
   * labels close together. No ancestor lookup or per-row bitmap is needed. */
  private async *initialDisclosureChanges(
    spans: number[],
    signal: AbortSignal,
    onPosition?: (ordinal: number, rows: number) => void,
  ): AsyncGenerator<Assignment> {
    const count = this.reference.root.count,
      stack: Assignment[] = [],
      budget = createReaderTaskBudget(signal);
    let at = 0,
      head = spans[0] ?? Infinity,
      body = -1;
    for await (const run of this.layoutRuns(0, count, signal)) {
      let cursor = run.from;
      onPosition?.(cursor, count);
      while (cursor < run.to) {
        const pause = budget();
        if (pause) await pause;
        const parent = stack.at(-1);
        if (!(head >= cursor)) throw Error("DSL 折叠标题顺序无效");
        if (cursor === head) {
          const end = head + spans[at + 1];
          if (!Number.isSafeInteger(end) || !(end > head && end <= (parent?.end ?? count)))
            throw Error("DSL 折叠标题范围无效");
          stack.push({ start: head, end, visible: run.visible });
          at += 2;
          head += spans[at] ?? Infinity;
          cursor++;
        } else {
          cursor = Math.min(run.to, head, parent?.end ?? count);
          if (run.visible) body = cursor - 1;
        }
        while (stack.at(-1)?.end === cursor) {
          const label = stack.pop()!,
            visible = body > label.start;
          if (visible !== label.visible) yield { start: label.start, end: label.start + 1, visible };
        }
      }
    }
  }

  /** A retained native disclosure needs its real label in the same geometry
   * root. Only containers crossing a changed interval boundary need repair:
   * a container wholly inside one run already changed head and body together.
   * Ordered endpoints keep just the current ancestor frontier, not a table
   * of every disclosure visited in the document. */
  async closeDisclosureHeads(
    previous: LogicalVisibility | undefined,
    signal: AbortSignal,
    onPosition?: (ordinal: number, rows: number) => void,
    spans?: number[],
  ) {
    if (!previous && spans)
      return this.editLayout(this.initialDisclosureChanges(spans, signal, onPosition), signal);
    const origin =
        previous ??
        (await this.edit([{ from: 0, to: this.source.manifest.flow!.count, visible: false }], signal)),
      frontier: { owner: LogicalDocumentNode; head: NativeDisclosureHead | null }[] = [],
      budget = createReaderTaskBudget(signal);
    let next = new LogicalVisibility(this.source, this.reference);
    const close = async () => {
      const { head } = frontier.pop()!;
      if (!head) return;
      // Descendants have already settled. Exclude this control itself so
      // neither its own label nor an orphaned inner label can sustain it.
      const visible = (await next.count(head.ordinal + 1, head.end, signal)) > 0,
        current = (await next.count(head.ordinal, head.ordinal + 1, signal)) > 0;
      if (visible !== current) next = await next.edit([{ from: head.from, to: head.to, visible }], signal);
    };
    const visit = async (ordinal: number) => {
      const pause = budget();
      if (pause) await pause;
      onPosition?.(ordinal, this.reference.root.count);
      const row = await this.source.layout!.get(ordinal, signal),
        node = await this.source.node(row.key, signal),
        ancestors: LogicalDocumentNode[] = [];
      for await (const ancestor of this.source.ancestors(node, signal))
        if (ancestor.tag === "details") ancestors.push(ancestor);
      ancestors.reverse();
      let shared = 0;
      while (shared < frontier.length && frontier[shared].owner.key === ancestors[shared]?.key) shared++;
      while (frontier.length > shared) await close();
      for (const owner of ancestors.slice(shared)) {
        let head: NativeDisclosureHead | null = null;
        for await (const child of nativeStructureChildren(this.source, owner, signal))
          if (child.node.tag === "summary") {
            head = await nativeDisclosureHead(this.source, child.node, signal);
            break;
          }
        frontier.push({ owner, head });
      }
    };
    for await (const change of this.changes(origin, signal)) {
      await visit(change.from);
      if (change.to > change.from + 1) await visit(change.to - 1);
    }
    while (frontier.length) await close();
    signal.throwIfAborted();
    return next;
  }

  /** Shared disclosure labels support another member's native container;
   * they do not make their excluded authored owner an inspected block again. */
  async memberVisible(ranges: AsyncIterable<LogicalDocumentInterval>, signal: AbortSignal): Promise<boolean> {
    for await (const range of ranges)
      for (const retained of await this.retain([range], signal)) {
        let from = retained.from;
        while (from < retained.to) {
          const row = await this.source.layout!.locate(from, signal),
            node = await this.source.node(row.value.key, signal);
          if (!(await nativeDisclosureHead(this.source, node, signal))) return true;
          from = row.start + row.extent;
        }
      }
    return false;
  }

  /** The selection, independent of user folds or a retired reading window,
   * determines whether the heading still controls any native content. */
  async sectionHasContent(body: LogicalDocumentNode, signal: AbortSignal) {
    if (!this.filtered) return true;
    const range = await this.source.position(body, signal);
    return range.from < range.to && (await this.retainShells([range], signal)).length > 0;
  }

  /** A support shell only describes retained native descendants. Keep its
   * original receipt when the same visibility root still selects a unit. */
  async retainShells<Shell extends LogicalDocumentInterval>(shells: Iterable<Shell>, signal: AbortSignal) {
    const retained: Shell[] = [],
      budget = createReaderTaskBudget(signal);
    for (const shell of shells) {
      const pause = budget();
      if (pause) await pause;
      const { start, end } = await this.coveringBounds(shell.from, shell.to, signal);
      if (await this.count(start, end, signal)) retained.push(shell);
    }
    return retained;
  }

  /** Support controls use the same selection as body rows. Structural shells
   * can remain without reintroducing an excluded ancestor member's content. */
  async retain(ranges: LogicalDocumentInterval[], signal: AbortSignal): Promise<LogicalDocumentInterval[]> {
    signal.throwIfAborted();
    if (!this.filtered) return ranges;
    if (!this.reference.root.extent) return [];
    const result: LogicalDocumentInterval[] = [],
      layout = this.source.layout!,
      budget = createReaderTaskBudget(signal);
    for (const range of ranges) {
      const { start, end } = await this.coveringBounds(range.from, range.to, signal);
      const stack = [{ cursor: this.cursor(this.reference.root), from: 0 }];
      while (stack.length) {
        const pause = budget();
        if (pause) await pause;
        const { cursor, from } = stack.pop()!,
          to = from + cursor.count;
        if (to <= start || from >= end || cursor.visible === false) continue;
        if (cursor.visible === true) {
          const lower = Math.max(range.from, await layout.prefix(Math.max(start, from), signal)),
            upper = Math.min(range.to, await layout.prefix(Math.min(end, to), signal)),
            last = result.at(-1);
          if (last && last.to === lower) last.to = upper;
          else result.push({ from: lower, to: upper });
        } else {
          const children = [cursor];
          await this.expand(children, signal);
          let offset = from;
          const ordered = children.reverse().map((child) => {
            const row = { cursor: child, from: offset };
            offset += child.count;
            return row;
          });
          for (let at = ordered.length - 1; at >= 0; at--) stack.push(ordered[at]);
        }
      }
    }
    return result;
  }
}
