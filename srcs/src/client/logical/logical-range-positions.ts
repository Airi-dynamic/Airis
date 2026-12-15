import {
  LogicalRangeAnchors,
  LogicalRangePages,
  type LogicalAddressIndex,
  type LogicalRangeAnchor,
  type LogicalRangePagePosition,
} from "./logical-addresses";
import {
  LogicalRange,
  isLogicalRangeRef,
  logicalDirectoryCache,
  type LogicalRangeRef,
} from "./logical-range";
import { payloadDirectoryFromPage, type PayloadDirectory } from "../resources/payload-directory";
import { canonical } from "../../shared/canonical.mjs";

export type RangePositionsV1 = {
  version: 1;
  root: LogicalRangeRef;
  anchors: LogicalAddressIndex | null;
  pages: LogicalAddressIndex;
};
type PlacedPage = { reference: LogicalRangeRef; ordinal: number; start: number };
type ParentPosition = { parent: string; beforeCount: number; beforeExtent: number };
type PositionStep = ParentPosition | LogicalRangePagePosition;
function internalParents(page: LogicalRangePagePosition, positions: Map<string, PositionStep>) {
  for (const [digest, parent, beforeCount, beforeExtent] of page.parents ?? [])
    if (!positions.has(digest)) positions.set(digest, { parent, beforeCount, beforeExtent });
}

/** Stable keys name a leaf and local slot. Only that leaf's parent path is
 * placed; completed prefixes share the existing byte-budgeted directory cache.
 * Count and extent stay separate, so flow order never becomes pixel geometry. */
export class LogicalRangePositions {
  private anchors: LogicalRangeAnchors | null;
  private pages: LogicalRangePages;
  private range: LogicalRange<unknown>;
  constructor(
    readonly reference: RangePositionsV1,
    base = document.baseURI,
    directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    if (reference.version !== 1 || !isLogicalRangeRef(reference.root)) throw Error("逻辑范围位置目录无效");
    this.anchors = reference.anchors ? new LogicalRangeAnchors(reference.anchors, base, directory) : null;
    this.pages = new LogicalRangePages(reference.pages, base, directory);
    // A position walk consumes directory records. The bounded physical pack
    // can satisfy its next ancestor/leaf without another narrow HTTP request.
    this.range = new LogicalRange(reference.root, base, undefined, directory, undefined, true);
  }
  private async cacheRootChildren(signal: AbortSignal): Promise<Map<string, PlacedPage>> {
    // The current authenticated range already places its direct children.
    // Read that bounded page alongside a cold leaf lookup, so a local parent
    // hint can join the current root without another serial directory read.
    const root = this.reference.root,
      page = await this.range.page(root, signal),
      positions = new Map<string, PlacedPage>();
    let ordinal = 0,
      start = 0;
    for (const child of page.children ?? []) {
      const key = `logical-range-position:${root.digest}:${this.reference.pages.root.ref}:${child.digest}`,
        value = { reference: child, ordinal, start };
      positions.set(child.digest, value);
      logicalDirectoryCache.putValue(key, value, (key.length + JSON.stringify(value).length) * 2);
      ordinal += child.count;
      start += child.extent;
    }
    return positions;
  }
  private async pagePosition(digest: string, signal: AbortSignal): Promise<PlacedPage> {
    const cacheKey = (hash: string) =>
        `logical-range-position:${this.reference.root.digest}:${this.reference.pages.root.ref}:${hash}`,
      path: { digest: string; page: PositionStep }[] = [],
      parents = new Map<string, PositionStep>(),
      seen = new Set<string>();
    let cursor = digest,
      placed: PlacedPage | undefined,
      rootChildren: Promise<Map<string, PlacedPage>> | undefined,
      rootPositions: Map<string, PlacedPage> | undefined;
    for (;;) {
      signal.throwIfAborted();
      if (cursor === this.reference.root.digest) {
        // The current manifest already places its own root at zero. A local
        // leaf's authenticated parent path joins that root; looking the root
        // up again only repeats the global index descent.
        placed = { reference: this.reference.root, ordinal: 0, start: 0 };
        break;
      }
      placed = rootPositions?.get(cursor) ?? logicalDirectoryCache.getValue<PlacedPage>(cacheKey(cursor));
      if (placed) break;
      if (seen.has(cursor)) throw Error("逻辑范围位置祖先形成循环");
      seen.add(cursor);
      let page = parents.get(cursor);
      if (!page) {
        const [value, roots] = await Promise.all([
          this.pages.get(cursor, signal),
          (rootChildren ??= this.cacheRootChildren(signal)),
        ]);
        rootPositions = roots;
        if (!value || value.reference.digest !== cursor) throw Error("逻辑范围位置页缺失");
        internalParents(value, parents);
        page = value;
      }
      path.push({ digest: cursor, page });
      if (page.parent === null) {
        if (cursor !== this.reference.root.digest || page.beforeCount !== 0 || page.beforeExtent !== 0)
          throw Error("逻辑范围位置不属于当前根");
        placed = { reference: this.reference.root, ordinal: 0, start: 0 };
        break;
      }
      cursor = page.parent;
    }
    for (let at = path.length - 1; at >= 0; at--) {
      const { page, digest } = path[at];
      placed = {
        reference: "reference" in page ? page.reference : placed.reference,
        ordinal: placed.ordinal + page.beforeCount,
        start: placed.start + page.beforeExtent,
      };
      // A compact internal hop proves an offset, not a range declaration.
      // Cache only full records so placeRoots keeps its exact-root check.
      if ("reference" in page) {
        const key = cacheKey(digest);
        logicalDirectoryCache.putValue(key, placed, (key.length + JSON.stringify(placed).length) * 2);
      }
    }
    return placed;
  }
  private async place(anchor: LogicalRangeAnchor, signal: AbortSignal) {
    signal.throwIfAborted();
    const page = await this.pagePosition(anchor[0], signal),
      slot = anchor[1];
    if (slot >= page.reference.count) throw Error("逻辑范围锚点超出叶页");
    return { page, slot, ordinal: page.ordinal + slot };
  }
  private async pagePositions(
    hashes: Iterable<string>,
    signal: AbortSignal,
  ): Promise<Map<string, PlacedPage>> {
    const requested = [...new Set(hashes)],
      pages = new Map<string, PositionStep>(),
      placed = new Map<string, PlacedPage>(),
      cacheKey = (hash: string) =>
        `logical-range-position:${this.reference.root.digest}:${this.reference.pages.root.ref}:${hash}`;
    let frontier = requested,
      rootChildren: Promise<Map<string, PlacedPage>> | undefined;
    while (frontier.length) {
      signal.throwIfAborted();
      const missing: string[] = [];
      for (const hash of frontier) {
        if (hash === this.reference.root.digest) {
          placed.set(hash, { reference: this.reference.root, ordinal: 0, start: 0 });
          continue;
        }
        const known = logicalDirectoryCache.getValue<PlacedPage>(cacheKey(hash));
        if (known) placed.set(hash, known);
        else if (!pages.has(hash)) missing.push(hash);
      }
      const [values, roots] = await Promise.all([
          this.pages.getMany(missing, signal),
          missing.length ? (rootChildren ??= this.cacheRootChildren(signal)) : undefined,
        ]),
        next = new Set<string>();
      for (const [hash, position] of roots ?? []) placed.set(hash, position);
      for (const hash of missing) {
        const page = values.get(hash);
        if (!page || page.reference.digest !== hash) throw Error("逻辑范围位置页缺失");
        pages.set(hash, page);
        internalParents(page, pages);
        if (page.parent === null) {
          if (hash !== this.reference.root.digest || page.beforeCount !== 0 || page.beforeExtent !== 0)
            throw Error("逻辑范围位置不属于当前根");
          placed.set(hash, { reference: this.reference.root, ordinal: 0, start: 0 });
        } else {
          let parent = page.parent;
          const seen = new Set<string>();
          while (pages.has(parent) && !placed.has(parent)) {
            if (seen.has(parent)) throw Error("逻辑范围位置祖先形成循环");
            seen.add(parent);
            const step = pages.get(parent)!;
            if (step.parent === null) break;
            parent = step.parent;
          }
          if (!placed.has(parent) && !pages.has(parent)) next.add(parent);
        }
      }
      frontier = [...next];
    }
    const resolve = (hash: string, seen = new Set<string>()): PlacedPage => {
      const known = placed.get(hash);
      if (known) return known;
      if (seen.has(hash)) throw Error("逻辑范围位置祖先形成循环");
      seen.add(hash);
      const page = pages.get(hash)!;
      const parent = resolve(page.parent!, seen),
        value = {
          reference: "reference" in page ? page.reference : parent.reference,
          ordinal: parent.ordinal + page.beforeCount,
          start: parent.start + page.beforeExtent,
        },
        key = cacheKey(hash);
      if ("reference" in page) {
        placed.set(hash, value);
        logicalDirectoryCache.putValue(key, value, (key.length + JSON.stringify(value).length) * 2);
      }
      return value;
    };
    for (const hash of requested) resolve(hash);
    return placed;
  }
  /** Locate whole immutable subtrees. Matching their complete declarations
   * proves that every local ordinal belongs to the same contiguous placement. */
  async placeRoots(
    roots: Iterable<LogicalRangeRef>,
    signal: AbortSignal,
    orderedFrom?: number,
  ): Promise<Map<string, number>> {
    const requested = [...roots],
      result = new Map<string, number>();
    if (orderedFrom !== undefined) {
      const wanted = new Map(requested.map((root) => [root.digest, root])),
        end = Math.min(
          this.reference.root.count,
          orderedFrom + requested.reduce((count, root) => count + root.count, 0),
        ),
        pending = [{ reference: this.reference.root, ordinal: 0 }];
      while (pending.length && result.size < wanted.size) {
        signal.throwIfAborted();
        const { reference, ordinal } = pending.pop()!;
        if (ordinal >= end || ordinal + reference.count <= orderedFrom) continue;
        const selected = wanted.get(reference.digest);
        if (selected) {
          if (canonical(reference) !== canonical(selected)) throw Error("逻辑子范围与当前放置不一致");
          await this.range.page(reference, signal);
          result.set(reference.digest, ordinal);
          // A whole selected subtree owns its ordinal span. Context and long
          // source groups do not enumerate thousands of individual shards.
          continue;
        }
        const page = await this.range.page(reference, signal);
        if (page.source) pending.push({ reference: page.source, ordinal });
        else if (page.children) {
          let start = ordinal;
          const children = [];
          for (const child of page.children) {
            if (start < end && start + child.count > orderedFrom)
              children.push({ reference: child, ordinal: start });
            start += child.count;
          }
          pending.push(...children.reverse());
        }
      }
    }
    const missing = requested.filter((root) => !result.has(root.digest)),
      positions = await this.pagePositions(
        missing.map((root) => root.digest),
        signal,
      );
    for (const root of missing) {
      signal.throwIfAborted();
      const position = positions.get(root.digest)!;
      if (
        canonical(position.reference) !== canonical(root) ||
        position.ordinal < 0 ||
        position.ordinal + root.count > this.reference.root.count
      )
        throw Error("逻辑子范围与当前放置不一致");
      await this.range.page(root, signal);
      result.set(root.digest, position.ordinal);
    }
    return result;
  }
  async get(key: string, signal: AbortSignal): Promise<number | null> {
    signal.throwIfAborted();
    const anchor = await this.anchors?.get(key, signal);
    return anchor ? (await this.place(anchor, signal)).ordinal : null;
  }
  /** A paginated navigation product already owns this source-local anchor.
   * Only its current parent placement remains to be read. */
  async positionOf(anchor: LogicalRangeAnchor, signal: AbortSignal): Promise<number> {
    return (await this.place(anchor, signal)).ordinal;
  }
  async getMany(keys: Iterable<string>, signal: AbortSignal): Promise<Map<string, number>> {
    signal.throwIfAborted();
    const anchors = await this.anchors?.getMany(keys, signal),
      result = new Map<string, number>();
    if (!anchors) return result;
    const positions = await this.pagePositions(
      [...anchors.values()].map((anchor) => anchor[0]),
      signal,
    );
    for (const [key, anchor] of anchors) {
      signal.throwIfAborted();
      const page = positions.get(anchor[0])!;
      if (anchor[1] >= page.reference.count) throw Error("逻辑范围锚点超出叶页");
      result.set(key, page.ordinal + anchor[1]);
    }
    return result;
  }
  async locate(key: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const anchor = await this.anchors?.get(key, signal);
    if (!anchor) return null;
    const { page, slot, ordinal } = await this.place(anchor, signal),
      leaf = await this.range.page(page.reference, signal);
    if (!leaf.rows) throw Error("逻辑范围锚点没有指向叶页");
    let start = page.start;
    for (let at = 0; at < slot; at++) start += leaf.rows[at].extent;
    return { ordinal, start, extent: leaf.rows[slot].extent, value: leaf.rows[slot].value };
  }
}
