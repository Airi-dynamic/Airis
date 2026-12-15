import { IndexTree } from "../../shared/search/index-tree.mjs";
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import {
  logicalAddressFile,
  logicalAddressIndexValid,
  logicalAddressValueValid,
} from "../../shared/logical/logical-addresses.mjs";
import { resources } from "./resource-provider";
import { inflateContentText } from "./content-gzip";
import { ByteCache } from "./byte-cache";
import { PAYLOAD_DIRECTORY_LIMITS } from "../../shared/wire/payload-pack.mjs";
import { SharedReads } from "./shared-read";
import { LogicalRange, logicalDirectoryCache } from "../logical/logical-range";
import type { LogicalRangeRef, LogicalRangePage } from "../logical/logical-range";
import type { LogicalLayoutRecord } from "../logical/logical-document";
import { payloadMountRowsValid, payloadMountRowValid } from "../../shared/wire/payload-mount-rows.mjs";
import type { CompiledReadingUnit } from "../reading/windows/compiled-reading-view";
import {
  placeCompiledReadingUnit,
  type LocalReadingUnit,
  type SharedReadingNode,
  type ReadingLeafClosure,
  readingLeafShared,
} from "../reading/windows/compiled-reading-placement";
import { readingSharedValid, readingLeafValid } from "../../shared/wire/reading-unit.mjs";
import { rememberShardContent } from "../reading/windows/shard-content";

type Directory = {
  version: 1;
  index?: Parameters<typeof logicalAddressIndexValid>[0];
  mounts?: Parameters<typeof logicalAddressIndexValid>[0];
  mountRows?: {
    layoutRoot: string;
    root: LogicalRangeRef;
    reading?: 1 | 2 | 3 | 4;
    light?: true;
    directPlacements?: true;
    shared?: Parameters<typeof logicalAddressIndexValid>[0];
  };
  placements?: Parameters<typeof logicalAddressIndexValid>[0];
  mountDirect?: { root: string; entries: [key: string, body: string | null][] };
  contentRoot?: string;
  flowRoot?: string;
  textLayoutRoot?: string;
  direct?: [digest: string, address: string][];
  directIndexRoots?: string[];
  directRangeRoots?: string[];
};
let current: { marker: HTMLElement; wire: string; base: string; reader: PayloadDirectory } | null = null;
const pages = new ByteCache(2 * 1024 ** 2);
const pendingPages = new SharedReads<Uint8Array>();
type MountGroup = {
  version: 1;
  kind: "payload-mount-group";
  key: string;
  root: string;
  document?: string;
  placement?: { content: LogicalRangeRef; ordinal: number };
  textLayout?: {
    root?: string;
    record: Omit<LogicalLayoutRecord, "from" | "to">;
    from?: number;
    extent: number;
  };
  complete: boolean;
  wholePacks: boolean;
  members: [string, string][];
  reading?: CompiledReadingUnit | LocalReadingUnit;
};
type ReadingUnit = {
  kind: "payload-reading-unit";
  key: string;
  reading: CompiledReadingUnit | LocalReadingUnit;
};
type MountRow = MountGroup | ReadingUnit | { key: string; body: string; ordinary?: boolean } | null;
export type ReadingLayoutRow = Exclude<MountRow, null> & {
  layout: Omit<LogicalLayoutRecord, "from" | "to">;
};
type ReadingPage = LogicalRangePage<MountRow> & { reading?: ReadingLeafClosure };
const pendingGroups = new SharedReads<MountGroup | ReadingUnit>();
const trace = typeof location !== "undefined" && new URL(location.href).searchParams.has("reader-timing");
const timing = { count: 0, nodes: 0, summedMs: 0 };
export function payloadDirectoryTimings(before = { count: 0, nodes: 0, summedMs: 0 }) {
  return trace
    ? {
        count: timing.count - before.count,
        nodes: timing.nodes - before.nodes,
        summedMs: timing.summedMs - before.summedMs,
      }
    : undefined;
}
addEventListener("pagehide", () => pages.clear());

/** Directory nodes use the direct resource channel: resolving a physical
 * address must never recursively ask the same directory for its own pages.
 * Logical payloads still verify their original digest after slicing a pack. */
export class PayloadDirectory {
  readonly identity: string;
  private readonly cachePrefix: string;
  private readonly direct = new Map<string, string>();
  private readonly mountDirect = new Map<string, string | null>();
  private readonly mountRows?: LogicalRange<MountRow>;
  private readonly directIndexRoots = new Set<string>();
  private readonly directRangeRoots = new Set<string>();
  constructor(
    private directory: Directory,
    readonly base: string,
  ) {
    if (
      directory.version !== 1 ||
      (directory.contentRoot !== undefined && !/^[a-f0-9]{64}$/u.test(directory.contentRoot)) ||
      (directory.flowRoot !== undefined && !/^[a-f0-9]{64}$/u.test(directory.flowRoot)) ||
      (directory.textLayoutRoot !== undefined && !/^[a-f0-9]{64}$/u.test(directory.textLayoutRoot)) ||
      (!directory.index &&
        !directory.mounts &&
        !directory.mountRows &&
        !directory.directIndexRoots?.length &&
        !directory.directRangeRoots?.length) ||
      (directory.mountRows && !payloadMountRowsValid(directory.mountRows)) ||
      (directory.index &&
        (!logicalAddressIndexValid(directory.index) || directory.index.kind !== "payload")) ||
      (directory.mounts &&
        (!logicalAddressIndexValid(directory.mounts) || directory.mounts.kind !== "reference")) ||
      (directory.placements &&
        (!logicalAddressIndexValid(directory.placements) ||
          directory.placements.kind !== "ordinal" ||
          !directory.contentRoot))
    )
      throw Error("正文物理资源目录无效");
    if (directory.mountRows)
      // These final transport-directory pages have direct immutable addresses;
      // looking them up through their own physical directory would add a cycle.
      this.mountRows = new LogicalRange(directory.mountRows.root, base, logicalDirectoryCache, null);
    if (directory.directIndexRoots !== undefined) {
      if (
        !Array.isArray(directory.directIndexRoots) ||
        directory.directIndexRoots.some((root) => typeof root !== "string" || !/^[a-f0-9]{64}$/u.test(root))
      )
        throw Error("正文独立索引根无效");
      for (const root of directory.directIndexRoots) this.directIndexRoots.add(root);
    }
    if (directory.directRangeRoots !== undefined) {
      if (
        !Array.isArray(directory.directRangeRoots) ||
        directory.directRangeRoots.some((root) => typeof root !== "string" || !/^[a-f0-9]{64}$/u.test(root))
      )
        throw Error("正文独立范围根无效");
      for (const root of directory.directRangeRoots) this.directRangeRoots.add(root);
    }
    for (const [digest, address] of directory.direct ?? []) {
      if (
        !/^[a-f0-9]{64}$/u.test(digest) ||
        (address !== logicalAddressFile(digest) && !logicalAddressValueValid("payload", address))
      )
        throw Error("正文启动资源地址无效");
      this.direct.set(digest, address);
    }
    if (directory.mountDirect) {
      if (directory.mountDirect.root !== directory.mounts?.root.ref)
        throw Error("正文启动挂载地址属于不同目录");
      for (const [key, body] of directory.mountDirect.entries) {
        if (
          !logicalAddressValueValid("reference", key) ||
          (body !== null && !logicalAddressValueValid("reference", body))
        )
          throw Error("正文启动挂载地址无效");
        this.mountDirect.set(key, body);
      }
    }
    this.directory = Object.freeze({
      ...directory,
      ...(directory.index
        ? { index: Object.freeze({ ...directory.index, root: Object.freeze({ ...directory.index.root }) }) }
        : {}),
      ...(directory.mounts
        ? {
            mounts: Object.freeze({ ...directory.mounts, root: Object.freeze({ ...directory.mounts.root }) }),
          }
        : {}),
      ...(directory.mountRows
        ? {
            mountRows: Object.freeze({
              ...directory.mountRows,
              root: Object.freeze({ ...directory.mountRows.root }),
            }),
          }
        : {}),
      ...(directory.placements
        ? {
            placements: Object.freeze({
              ...directory.placements,
              root: Object.freeze({ ...directory.placements.root }),
            }),
          }
        : {}),
    });
    this.identity = JSON.stringify([
      base,
      this.directory.index,
      this.directory.mounts,
      this.directory.mountRows,
      this.directory.placements,
      this.directory.contentRoot,
      this.directory.flowRoot,
      this.directory.textLayoutRoot,
      [...this.directIndexRoots].sort(),
      [...this.directRangeRoots].sort(),
    ]);
    // Include every root descriptor field, not just its content digest. A
    // cached lookup is a proof for this exact immutable index declaration.
    this.cachePrefix =
      "payload-address:" + portableIndexCodec.digest(JSON.stringify(this.directory.index ?? null)) + ":";
  }
  directIndex(root: string, base: string): boolean {
    return (
      this.directIndexRoots.has(root) &&
      new URL(logicalAddressFile(root), this.base).href === new URL(logicalAddressFile(root), base).href
    );
  }
  directRange(root: string, base: string): boolean {
    return (
      this.directRangeRoots.has(root) &&
      new URL(logicalAddressFile(root), this.base).href === new URL(logicalAddressFile(root), base).href
    );
  }
  hasFlowPlacements(root: string): boolean {
    return Boolean(this.directory.placements && this.directory.flowRoot === root);
  }
  hasReadingUnits(layoutRoot: string): boolean {
    return (
      this.directory.mountRows?.layoutRoot === layoutRoot &&
      (this.directory.mountRows.reading === 1 ||
        this.directory.mountRows.reading === 2 ||
        this.directory.mountRows.reading === 3 ||
        this.directory.mountRows.reading === 4)
    );
  }
  /** The public reading rows also carry the native layout and flow extents.
   * Keep the native root as its semantic identity; only selection uses this
   * completed transport tree. Local/older documents retain their own layout. */
  readingLayout(layout: LogicalRangeRef, base: string): LogicalRange<ReadingLayoutRow> | null {
    const rows = this.directory.mountRows;
    if (
      rows?.reading !== 4 ||
      rows.light !== true ||
      rows.layoutRoot !== layout.digest ||
      new URL(logicalAddressFile(layout.digest), this.base).href !==
        new URL(logicalAddressFile(layout.digest), base).href
    )
      return null;
    if (rows.root.count !== layout.count || rows.root.extent !== layout.extent)
      throw Error("编译阅读目录与当前排版范围不一致");
    return this.mountRows as LogicalRange<ReadingLayoutRow>;
  }
  private async readingRow(
    row: { key: string; ordinal?: number },
    signal: AbortSignal,
    classification = false,
    leaf?: (page: ReadingPage) => void,
  ): Promise<MountRow> {
    if (row.ordinal === undefined || !this.mountRows) return null;
    const { value, page } = await this.mountRows.getWithPage(row.ordinal, signal);
    leaf?.(page);
    if (!payloadMountRowValid(value) || (value && value.key !== row.key))
      throw Error("阅读目录与当前排版行不一致");
    if (!value || !("body" in value) || (classification && typeof value.ordinary === "boolean")) return value;
    const body = value.body,
      url = new URL(logicalAddressFile(body), this.base).href,
      cacheKey = "payload-mount:" + body;
    return (
      logicalDirectoryCache.getValue<MountGroup | ReadingUnit>(cacheKey) ??
      (await pendingGroups.read(JSON.stringify([url, body]), signal, async (lifetime) => {
        const wire = await inflateContentText(
            await resources.read(
              { url, digest: body, encoding: "payload-script", cache: "parallel" },
              lifetime,
            ),
            lifetime,
          ),
          parsed = JSON.parse(wire) as MountGroup | ReadingUnit;
        if (!payloadMountRowValid(parsed) || parsed.key !== row.key) throw Error("阅读片段与目录不一致");
        let bytes = wire.length * 2;
        if (parsed.reading?.contents) {
          // Closed fields have the ordinary decoded-content lifetime. Keeping
          // their strings in this routing/recipe cache as well lets one Context
          // evict the small directory paths needed by the following screen.
          for (const [digest, text] of parsed.reading.contents) rememberShardContent(digest, text);
          const { contents: _contents, ...reading } = parsed.reading;
          parsed.reading = reading;
          bytes = JSON.stringify(parsed).length * 2;
        }
        logicalDirectoryCache.putValue(cacheKey, parsed, bytes);
        return parsed;
      }))
    );
  }
  /** The ordered reference already describes the mounting boundary. Older
   * references share the normal body read, without opening native source trees. */
  async readingKinds(
    layoutRoot: string,
    rows: Iterable<{ key: string; ordinal?: number }>,
    signal: AbortSignal,
  ): Promise<Map<string, boolean> | null> {
    if (!this.hasReadingUnits(layoutRoot)) return null;
    const leaves = new Set<ReadingPage>(),
      kinds = new Map(
        await Promise.all(
          [...rows].map(async (row) => {
            const value = await this.readingRow(row, signal, true, (leaf) => leaves.add(leaf)),
              ordinary = value && ("body" in value ? value.ordinary : value.reading?.ordinary);
            if (typeof ordinary !== "boolean") throw Error("编译阅读目录缺少请求的片段");
            return [row.key, ordinary] as const;
          }),
        ),
      );
    if (this.directory.mountRows?.reading === 3 || this.directory.mountRows?.reading === 4)
      for (const leaf of leaves) this.rememberReadingAddresses(leaf);
    return kinds;
  }
  private rememberReadingAddresses(leaf: ReadingPage) {
    if (!readingLeafValid(leaf.reading)) throw Error("阅读交付叶缺少原生准备闭包");
    for (const [digest, address] of leaf.reading!.members) {
      const cacheKey = this.cachePrefix + digest;
      logicalDirectoryCache.putValue(cacheKey, { address }, 96 + (cacheKey.length + address.length) * 2);
    }
  }
  /** Group only already-selected rows whose light delivery leaf is resident.
   * Missing/older metadata keeps its ordinary one-unit demand; planning never
   * opens another directory or acquires the rest of a leaf's native content. */
  readingUnitBatches<Row extends { key: string; ordinal?: number }>(
    layoutRoot: string,
    rows: readonly Row[],
  ): Row[][] {
    if (
      this.directory.mountRows?.reading !== 4 ||
      !this.directory.mountRows.light ||
      this.directory.mountRows.layoutRoot !== layoutRoot
    )
      return rows.map((row) => [row]);
    const batches = new Map<ReadingPage | Row, Row[]>();
    for (const row of rows) {
      let leaf: ReadingPage | undefined;
      const known =
        row.ordinal === undefined
          ? undefined
          : this.mountRows!.prepared(row.ordinal, (page) => (leaf = page));
      const identity = known?.value?.key === row.key && leaf ? leaf : row,
        batch = batches.get(identity);
      if (batch) batch.push(row);
      else batches.set(identity, [row]);
    }
    return [...batches.values()];
  }
  /** Ordered reading pages are the mount product, including rows which never
   * needed a legacy mount group. Their member addresses are ready for use. */
  async readingUnits(
    layoutRoot: string,
    rows: Iterable<{ key: string; ordinal?: number; from: number }>,
    signal: AbortSignal,
    options: {
      shards?: (keys: Iterable<string>, signal: AbortSignal) => Promise<Map<string, number>>;
      flows?: (keys: Iterable<string>, signal: AbortSignal) => Promise<Map<string, number>>;
    } = {},
  ) {
    if (!this.mountRows || layoutRoot !== this.directory.mountRows?.layoutRoot) return null;
    const delivered = this.directory.mountRows.reading === 3 || this.directory.mountRows.reading === 4,
      closures = new Map<ReadingPage, Map<string, SharedReadingNode>>();
    const values = await Promise.all(
      [...rows].map(async (row) => {
        let leaf: ReadingPage | undefined;
        const value = await this.readingRow(row, signal, false, (page) => (leaf = page));
        if (!value || !("reading" in value) || !value.reading) return null;
        if (delivered && leaf && !closures.has(leaf)) {
          this.rememberReadingAddresses(leaf);
          closures.set(leaf, readingLeafShared(leaf.reading!));
        }
        return { row, value, leaf };
      }),
    );
    if (this.hasReadingUnits(layoutRoot) && values.some((unit) => unit === null))
      throw Error("编译阅读目录缺少请求的片段");
    const selected = values.filter((unit): unit is NonNullable<typeof unit> => unit !== null),
      sharedKeys = new Set(
        selected.flatMap(({ value }) =>
          value.reading!.version === 2 ? value.reading!.shared.map(({ key }) => key) : [],
        ),
      ),
      shared = new Map<string, SharedReadingNode>(),
      scopes = new Map<string, number>(),
      shardKeys = new Set<string>();
    if (!delivered && sharedKeys.size) {
      const index = this.directory.mountRows?.shared;
      if (!index) throw Error("编译阅读目录缺少共享外壳");
      const found = await this.lookup(
        index,
        [...sharedKeys].map((key) => portableIndexCodec.digest(key)),
        signal,
      );
      for (const key of sharedKeys) {
        const entry = found.get(portableIndexCodec.digest(key));
        if (!readingSharedValid(entry) || entry.node.key !== key) throw Error("编译阅读共享外壳无效");
        shared.set(key, entry);
      }
    }
    const scopeKeys = new Set<string>();
    for (const entry of delivered
      ? []
      : [
          ...shared.values(),
          ...selected.flatMap(({ value }) => (value.reading!.version === 2 ? value.reading!.nodes : [])),
        ]) {
      if (!entry.shard) continue;
      if ("scope" in entry.shard) scopeKeys.add(entry.shard.scope);
      else shardKeys.add(entry.shard.key);
    }
    const directPlacements = this.directory.mountRows?.directPlacements,
      flowKeys = new Set([...shared.values()].flatMap((entry) => (entry.flowKey ? [entry.flowKey] : [])));
    let shards = new Map<string, number>(),
      flows = new Map<string, number>();
    const readPlacements = async () => {
      const named: [string, Map<string, number>, string][] = [
        ...[...scopeKeys].map((key) => [key, scopes, key] as [string, Map<string, number>, string]),
        ...(directPlacements
          ? [
              ...[...flowKeys].map(
                (key) => ["flow-node:" + key, flows, key] as [string, Map<string, number>, string],
              ),
              ...[...shardKeys].map(
                (key) => ["shard-node:" + key, shards, key] as [string, Map<string, number>, string],
              ),
            ]
          : []),
      ];
      if (named.length) {
        if (!this.directory.placements) throw Error("编译阅读目录缺少来源放置");
        const found = await this.lookup(
          this.directory.placements,
          named.map(([name]) => portableIndexCodec.digest(name)),
          signal,
        );
        for (const [name, target, key] of named) {
          const value = found.get(portableIndexCodec.digest(name));
          if (!logicalAddressValueValid("ordinal", value)) throw Error("编译阅读来源放置无效");
          target.set(key, value);
        }
      }
    };
    if (!delivered && directPlacements) await readPlacements();
    else if (!delivered)
      [shards, flows] = await Promise.all([
        shardKeys.size && options.shards ? options.shards(shardKeys, signal) : new Map<string, number>(),
        flowKeys.size && options.flows ? options.flows(flowKeys, signal) : new Map<string, number>(),
        readPlacements(),
      ]);
    return selected.map(({ row, value, leaf }) => {
      const reading =
        value.reading!.version === 2
          ? placeCompiledReadingUnit(
              value.reading!,
              row.from,
              delivered ? closures.get(leaf!)! : shared,
              scopes,
              shards,
              flows,
            )
          : value.reading!;
      for (const [digest, text] of reading.contents ?? []) rememberShardContent(digest, text);
      const members = new Map<string, string>([
          ...(value.kind === "payload-mount-group" ? value.members : []),
          ...(reading.members ?? []),
        ]),
        nativeMembers = reading.ordinary
          ? new Set((reading.members ?? []).map(([digest]) => digest))
          : undefined;
      const requests = [...members].flatMap(([digest, address]) => {
        const cacheKey = this.cachePrefix + digest;
        logicalDirectoryCache.putValue(cacheKey, { address }, 96 + (cacheKey.length + address.length) * 2);
        // Plain native fragments already name their complete recipe closure.
        // Keep legacy addresses available without fetching their discovery trees.
        if (nativeMembers && !nativeMembers.has(digest)) return [];
        return [
          {
            url: new URL(logicalAddressFile(digest), this.base).href,
            digest,
            address: new URL(address, this.base).href,
          },
        ];
      });
      return { key: row.key, reading, requests };
    });
  }
  async scopeFlowPlacement(document: string, signal: AbortSignal) {
    if (!this.directory.placements || !this.directory.flowRoot) return null;
    const key = portableIndexCodec.digest("flow:" + document),
      ordinal = (await this.lookup(this.directory.placements, [key], signal)).get(key);
    if (ordinal === undefined) return null;
    if (!logicalAddressValueValid("ordinal", ordinal)) throw Error("正文来源流位置无效");
    return { root: this.directory.flowRoot, ordinal };
  }
  async address(url: string, digest: string, signal: AbortSignal): Promise<string> {
    return (await this.addresses([{ url, digest }], signal)).get(url)!;
  }
  async addresses(
    requests: Iterable<{ url: string; digest: string }>,
    signal: AbortSignal,
  ): Promise<Map<string, string>> {
    signal.throwIfAborted();
    const { base, directory } = this,
      result = new Map<string, string>(),
      missing = new Map<string, { url: string; cacheKey: string }>();
    for (const { url, digest } of requests) {
      result.set(url, url);
      if (
        new URL(logicalAddressFile(digest), base).href !== url &&
        new URL("search-seeds/" + digest + ".bin", base).href !== url
      )
        continue;
      const direct = this.direct.get(digest);
      if (direct !== undefined) {
        result.set(url, new URL(direct, base).href);
        continue;
      }
      const cacheKey = this.cachePrefix + digest,
        known = logicalDirectoryCache.getValue<{ address: string | null }>(cacheKey);
      if (known) {
        if (known.address !== null) result.set(url, new URL(known.address, base).href);
      } else missing.set(portableIndexCodec.digest(digest), { url, cacheKey });
    }
    if (!missing.size) return result;
    const started = trace ? performance.now() : 0;
    // A caller supplies one actual preparation batch. Ordinary address() still
    // completes independently of unrelated speculative targets.
    const addresses = directory.index
      ? await this.lookup(directory.index, missing.keys(), signal)
      : new Map<string, string>();
    signal.throwIfAborted();
    if (trace) {
      timing.count += missing.size;
      timing.summedMs += performance.now() - started;
    }
    for (const [key, { url, cacheKey }] of missing) {
      const address = addresses.get(key);
      if (address !== undefined && !logicalAddressValueValid("payload", address))
        throw Error("正文物理资源地址无效");
      const value = address === undefined ? null : address;
      // Reuse the common byte-budgeted directory cache; no all-resolved address
      // table is attached to a document, pack or navigation lifetime.
      logicalDirectoryCache.putValue(
        cacheKey,
        Object.freeze({ address: value }),
        96 + cacheKey.length * 2 + (value?.length ?? 0) * 2,
      );
      if (value !== null) result.set(url, new URL(value, base).href);
    }
    return result;
  }
  /** Only caller-selected owners enter the address/text caches. Large owners
   * publish one wrapper hint and retain their ordinary cancellable range walk. */
  async mountGroups(
    keys: Iterable<string>,
    signal: AbortSignal,
    includePlacement = false,
    options: {
      metadataOnly?: boolean;
      rows?: { layoutRoot: string; values: Iterable<{ key: string; ordinal?: number }> };
    } = {},
  ) {
    signal.throwIfAborted();
    const index = this.directory.mounts;
    if (!index && !this.mountRows) return [];
    const wanted = [...new Set(keys)],
      orderedGroups = new Map<string, Exclude<MountRow, null>>(),
      rowOptions = options.rows;
    if (rowOptions && rowOptions.layoutRoot === this.directory.mountRows?.layoutRoot && this.mountRows) {
      const wantedKeys = new Set(wanted);
      await Promise.all(
        [...rowOptions.values]
          .filter((row) => wantedKeys.has(row.key) && row.ordinal !== undefined)
          .map(async (row) => {
            const value = await this.mountRows!.get(row.ordinal!, signal);
            if (!payloadMountRowValid(value) || (value !== null && value.key !== row.key))
              throw Error("顺序挂载目录与当前正文不一致");
            if (value !== null) orderedGroups.set(row.key, value);
          }),
      );
    }
    const missing = wanted.filter((key) => !orderedGroups.has(key) && !this.mountDirect.has(key)),
      locations =
        missing.length && index
          ? await this.lookup(
              index,
              missing.map((key) => portableIndexCodec.digest(key)),
              signal,
            )
          : new Map<string, string>();
    const groups = await Promise.all(
      wanted.map(async (key) => {
        const ordered = orderedGroups.get(key),
          body =
            ordered && "body" in ordered
              ? ordered.body
              : this.mountDirect.has(key)
                ? this.mountDirect.get(key)
                : locations.get(portableIndexCodec.digest(key));
        let value: MountGroup | ReadingUnit | undefined = ordered && "kind" in ordered ? ordered : undefined;
        if (!value && body == null) return null;
        if (!value && !logicalAddressValueValid("reference", body)) throw Error("正文挂载组地址无效");
        const cacheKey = "payload-mount:" + body;
        value ??= logicalDirectoryCache.getValue<MountGroup | ReadingUnit>(cacheKey);
        if (!value) {
          const url = new URL(logicalAddressFile(body!), this.base).href;
          value = await pendingGroups.read(JSON.stringify([url, body]), signal, async (lifetime) => {
            const text = await inflateContentText(
              await resources.read(
                {
                  url,
                  digest: body!,
                  encoding: "payload-script",
                  cache: "parallel",
                },
                lifetime,
              ),
              lifetime,
            );
            const group = JSON.parse(text) as MountGroup | ReadingUnit;
            if (!payloadMountRowValid(group)) throw Error("正文挂载组无效");
            lifetime.throwIfAborted();
            logicalDirectoryCache.putValue(cacheKey, group, text.length * 2);
            return group;
          });
        }
        if (value.key !== key) throw Error("正文挂载组与当前内容不一致");
        if (value.kind === "payload-reading-unit") return null;
        const requests: { url: string; digest: string; address: string }[] = [];
        for (const [digest, address] of [...value.members, ...(value.reading?.members ?? [])]) {
          if (options.metadataOnly && digest !== value.document && digest !== value.root) continue;
          const cacheKey = this.cachePrefix + digest;
          logicalDirectoryCache.putValue(
            cacheKey,
            Object.freeze({ address }),
            96 + (cacheKey.length + address.length) * 2,
          );
          if (!options.metadataOnly)
            requests.push({
              url: new URL(logicalAddressFile(digest), this.base).href,
              digest,
              address: new URL(address, this.base).href,
            });
        }
        const textLayoutRoot = value.document ? value.textLayout?.root : this.directory.textLayoutRoot;
        return {
          key,
          root: value.root,
          document: value.document,
          placement:
            value.placement && this.directory.contentRoot
              ? { ...value.placement, root: this.directory.contentRoot }
              : undefined,
          textLayout:
            value.textLayout && textLayoutRoot ? { ...value.textLayout, root: textLayoutRoot } : undefined,
          complete: value.complete,
          wholePacks: value.wholePacks,
          reading: value.reading,
          requests,
        };
      }),
    );
    signal.throwIfAborted();
    const selected = groups.filter((group): group is NonNullable<typeof group> => group !== null),
      documents = new Set(selected.flatMap((group) => (group.document ? [group.document] : []))),
      placements =
        includePlacement && this.directory.placements && documents.size
          ? await this.lookup(
              this.directory.placements,
              [...documents].map((document) => portableIndexCodec.digest(document)),
              signal,
            )
          : new Map<string, number>();
    signal.throwIfAborted();
    return selected.map((group) => {
      const ordinal = group.document ? placements.get(portableIndexCodec.digest(group.document)) : undefined;
      if (ordinal !== undefined && !logicalAddressValueValid("ordinal", ordinal))
        throw Error("正文来源分片放置无效");
      return {
        ...group,
        scopePlacement:
          ordinal !== undefined && this.directory.contentRoot
            ? { root: this.directory.contentRoot, ordinal }
            : undefined,
      };
    });
  }
  private async lookup(index: NonNullable<Directory["index"]>, keys: Iterable<string>, signal: AbortSignal) {
    const base = this.base;
    const tree = new IndexTree(
      {
        get: async (hash: string) => {
          if (trace) timing.nodes++;
          signal.throwIfAborted();
          const known = pages.get(hash);
          if (known) return known;
          const pageUrl = new URL(logicalAddressFile(hash), base).href;
          return pendingPages.read(JSON.stringify([pageUrl, hash]), signal, async (shared) => {
            const bytes = portableIndexCodec.utf8(
              await inflateContentText(
                await resources.read(
                  { url: pageUrl, digest: hash, encoding: "payload-script", cache: "parallel" },
                  shared,
                ),
                shared,
              ),
            );
            shared.throwIfAborted();
            pages.set(hash, bytes);
            return bytes;
          });
        },
      },
      PAYLOAD_DIRECTORY_LIMITS,
      portableIndexCodec,
      { concurrency: 4 },
    );
    return tree.getMany(index.root, keys);
  }
}

/** A prepared generation keeps its own root, even after its marker is swapped.
 * The same factory also prepares a received page before changing live DOM. */
export function payloadDirectoryFromMarker(
  marker: HTMLElement | null,
  base = document.baseURI,
): PayloadDirectory | null {
  if (!marker) return null;
  return new PayloadDirectory(JSON.parse(marker.textContent ?? ""), marker.dataset.compilerBase ?? base);
}
export function payloadDirectoryFromPage(): PayloadDirectory | null {
  if (typeof document === "undefined") return null;
  const marker = document.getElementById("airi-payload-directory");
  if (!marker) return null;
  const wire = marker.textContent ?? "",
    base = marker.dataset.compilerBase ?? document.baseURI;
  if (current?.marker !== marker || current.wire !== wire || current.base !== base)
    current = { marker, wire, base, reader: new PayloadDirectory(JSON.parse(wire), base) };
  return current.reader;
}
export async function payloadDirectoryAddress(
  url: string,
  digest: string,
  signal: AbortSignal,
): Promise<string> {
  const reader = payloadDirectoryFromPage();
  return reader ? reader.address(url, digest, signal) : url;
}
