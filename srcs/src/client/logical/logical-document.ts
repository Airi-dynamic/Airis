import type { PresentationTextRecipe } from "./body/logical-presentation-text";
import {
  compiledReadingContainer,
  type CompiledReadingPreparation,
} from "../reading/windows/compiled-reading-view";
import {
  LogicalAddresses,
  LogicalReferences,
  LogicalNodeBodies,
  type LogicalAddressIndex,
  type LogicalRangeAnchor,
} from "./logical-addresses";
import { LogicalSourceMembers, type LogicalSourceMembersReference } from "./body/logical-source-members";
import { LogicalRangePositions, type RangePositionsV1 } from "./logical-range-positions";
import {
  LogicalRange,
  logicalText,
  isLogicalRangeRef,
  logicalDirectoryCache,
  type LogicalRangeRef,
} from "./logical-range";
import { prepareShardContents, readShardContent } from "../reading/windows/shard-content";
import type { VirtualBox } from "../virtual/virtual-box";
import { logicalAddressFile } from "../../shared/logical/logical-addresses.mjs";
import { logicalNodeAddress, logicalSourceMemberAddress } from "../../shared/logical/logical-document.mjs";
import { createReaderTaskBudget } from "../virtual/cooperative-yield";
import { SharedReads } from "../resources/shared-read";
import { canonical } from "../../shared/canonical.mjs";
import {
  payloadDirectoryFromMarker,
  payloadDirectoryFromPage,
  type PayloadDirectory,
  type ReadingLayoutRow,
} from "../resources/payload-directory";
import { payloadMountRowValid, payloadReadingLayoutValid } from "../../shared/wire/payload-mount-rows.mjs";

export type LogicalDocumentAttribute = {
  readonly name: string;
  readonly value: string;
  readonly namespace?: string;
  readonly prefix?: string;
};

export type LogicalDocumentNode = {
  version: 1;
  kind: "logical-node";
  key: string;
  parent: string | null;
  type: "element" | "fragment" | "text" | "comment" | "unit" | "literal" | "markup" | "shard" | "slice";
  tag?: string;
  namespace?: string;
  attributes?: LogicalRangeRef;
  text?: LogicalRangeRef;
  fragments?: LogicalRangeRef;
  delivery?: LogicalRangeRef;
  slice?: { from: number; to: number };
  children: LogicalRangeRef;
  aliases: LogicalRangeRef;
  shards: number;
  shard?: number;
  occurrence?: string | null;
  scope?: string | null;
  span?: { count: number };
  marker?: { from: number; to: number };
  layoutRoot?: true;
  presentation?: {
    mount: "range" | "component";
    renderer?: "native" | "diagram";
    text: "ranges" | "native";
  };
  component?: {
    kind: "diagram";
    holes: string[];
    records?: Record<"node" | "group" | "label" | "edge", number>;
  };
};
/** A sparse native ancestor has no source children or attribute directory. */
export type LogicalReadingShell = Pick<
  LogicalDocumentNode,
  "version" | "key" | "parent" | "type" | "tag" | "namespace" | "span" | "marker" | "shard" | "component"
> & { kind: "reading-shell"; children: { count: number } };
export type LogicalDocumentSlice = { node: LogicalDocumentNode; from: number; to: number; start: number };
export type LogicalDocumentInterval = { from: number; to: number };
/** Adjacent display records share one range descent and one ancestor walk. */
export function mergeLogicalDocumentIntervals(input: LogicalDocumentInterval[]): LogicalDocumentInterval[] {
  const ranges: LogicalDocumentInterval[] = [];
  for (const range of input
    .filter(({ from, to }) => from !== to)
    .sort((left, right) => left.from - right.from)) {
    const previous = ranges.at(-1);
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to);
    else ranges.push({ ...range });
  }
  return ranges;
}
export type LogicalDocumentSelection = {
  node: LogicalDocumentNode;
  ranges: LogicalDocumentInterval[];
  start: number;
};
export type LogicalWindowPreparation = {
  /** Prepare only these already-read native owners for a local installation. */
  readingUnitKeys?: ReadonlySet<string>;
  /** Mounted controls and content stay in their live parents. Ancestor shells
   * remain in the sparse result to describe where new children belong. */
  liveNodeKeys?: ReadonlySet<string>;
  /** Only an installed complete unit can satisfy a selected unit's body. */
  liveUnitKeys?: ReadonlySet<string>;
  /** Private layout reservations for certified, still-mounted reading units. */
  retainedBoxes?: ReadonlyMap<string, VirtualBox>;
  /** Private native instances, including text/comment nodes, retain logical
   * identity without authored attributes or a permanent DOM skeleton. */
  bindNode?: (model: LogicalDocumentNode, native: Node) => void;
  bindShell?: (model: LogicalReadingShell, native: Node) => void;
  /** Restrict native identity receipts to the requested logical owners. */
  bindNodeKeys?: ReadonlySet<string>;
  componentShells?: boolean;
  shells?: { key: string; from: number; to: number }[];
  gap?: (from: number, to: number) => Promise<HTMLElement | null>;
  observe?: (
    phase:
      | "range"
      | "inline"
      | "cached"
      | "local"
      | "transport"
      | "boundaries"
      | "descriptors"
      | "descriptor-cache"
      | "descriptor-inline"
      | "descriptor-scope"
      | "descriptor-global"
      | "descriptor-prefetch"
      | "descriptor-attributes"
      | "placement-receipt"
      | "placement-scope"
      | "placement-global"
      | "placement-receipt-miss"
      | "scope-bound"
      | "scope-position-miss"
      | "scope-descriptor-miss"
      | "attributes"
      | "text"
      | "markup"
      | "yield",
    durationMs: number,
  ) => void;
  paths?: LogicalDocumentPaths;
};
export type LogicalDocumentPaths = Readonly<{ root: string }>;
export type LogicalAddressPreparationPhase = "locate" | "read" | "position";
type AddressPreparationObserver = (phase: LogicalAddressPreparationPhase, durationMs?: number) => void;
type PreparedChildPath = {
  digest: string;
  count: number;
  extent: number;
  span: number | undefined;
  type: LogicalDocumentNode["type"];
  ranges: LogicalDocumentInterval[];
  requested?: LogicalDocumentInterval[];
  children: { node: LogicalDocumentNode; start: number }[];
};
type PreparedDocumentPaths = {
  wholeDirectoryPacks: boolean;
  scopes: Map<string, LogicalDocumentReadScope>;
  children: Map<string, PreparedChildPath>;
  nodes: Map<string, LogicalDocumentNode>;
  positions: Map<string, LogicalDocumentInterval>;
  documents: Map<string, PreparedLocalDocument>;
  pendingDocuments: SharedReads<PreparedLocalDocument>;
  roots: Map<string, { node: string; scope: LogicalDocumentReadScope; bytes: number }>;
  shards: Map<string, { node: string; ordinal: number }>;
  textLayouts: Map<string, LogicalLayoutRecord>;
  compiled?: CompiledReadingPreparation;
  readingUnits: Map<string, CompiledReadingPreparation["entries"]>;
};
type PreparedLocalDocument = {
  source: LogicalDocument;
  bytes: number;
  root: LogicalDocumentNode;
  rootNode: string;
  rootOrdinal?: number;
  from?: number;
  shardOffset?: number;
};
const childPathRanges = (children: PreparedChildPath["children"]) =>
  mergeLogicalDocumentIntervals(
    children.map(({ node, start }) => ({ from: start, to: start + node.span!.count })),
  );
// A preparation owns only its requested paths. The reader can keep the last
// committed window's receipts until replacement, never a history of visits or
// detached DOM. Other callers release theirs with the operation as before.
const preparationPaths = new WeakMap<LogicalDocumentPaths, PreparedDocumentPaths>();
function coversRanges(covered: LogicalDocumentInterval[], requested: LogicalDocumentInterval[]): boolean {
  let index = 0;
  for (const range of requested) {
    while (index < covered.length && covered[index].to <= range.from) index++;
    if (!covered[index] || covered[index].from > range.from || covered[index].to < range.to) return false;
  }
  return true;
}
export type LogicalLayoutRecord = {
  presentationText?: PresentationTextRecipe;
  node: string;
  key: string;
  from: number;
  to: number;
  structure?: "filetree" | "list" | "diagram" | "bytelayout" | "timeline" | "matrix";
  component?: string;
  textUnits?: number;
  ignored?: true;
  ordinary?: boolean;
};
/** Layout extents count source-flow units. The authenticated traversal already
 * knows their document prefix, so placed coordinates never belong to cached
 * record bytes. Geometry ranges use pixel heights and do not use this adapter. */
class LogicalLayoutRange extends LogicalRange<LogicalLayoutRecord> {
  private input: LogicalRange<ReadingLayoutRow> | null;
  constructor(
    root: LogicalRangeRef,
    private inputBase: string,
    private inputDirectory: PayloadDirectory | null,
  ) {
    super(root, inputBase, undefined, inputDirectory, undefined, true);
    this.input = inputDirectory?.readingLayout(root, inputBase) ?? null;
  }
  override revised(root: LogicalRangeRef): LogicalLayoutRange {
    return new LogicalLayoutRange(root, this.inputBase, this.inputDirectory);
  }
  private decode<Row extends { start: number; extent: number; value: ReadingLayoutRow }>(row: Row) {
    const { value } = row,
      ordinary = "body" in value ? value.ordinary : value.reading?.ordinary;
    if (
      !payloadMountRowValid(value) ||
      !payloadReadingLayoutValid(value) ||
      typeof ordinary !== "boolean" ||
      ("reading" in value && value.reading?.extent !== row.extent)
    )
      throw Error("编译阅读片段缺少当前排版信息");
    return {
      ...row,
      value: { ...value.layout, from: row.start, to: row.start + row.extent, ordinary },
    };
  }
  private place<Row extends { ordinal: number; start: number; extent: number; value: LogicalLayoutRecord }>(
    row: Row,
  ): Row {
    const from = row.start,
      to = from + row.extent,
      reading = this.input?.prepared(row.ordinal),
      known = reading && this.decode(reading);
    if (known && (known.value.key !== row.value.key || known.start !== from || known.extent !== row.extent))
      throw Error("编译阅读目录与当前排版行不一致");
    const ordinary = known?.value.ordinary ?? row.value.ordinary;
    return row.value.from === from && row.value.to === to && row.value.ordinary === ordinary
      ? row
      : { ...row, value: { ...row.value, from, to, ...(ordinary === undefined ? {} : { ordinary }) } };
  }
  override prepared(ordinal: number) {
    const reading = this.input?.prepared(ordinal);
    if (reading) return this.decode(reading);
    const row = super.prepared(ordinal);
    return row && this.place(row);
  }
  // New delivery trees publish light layout/kind rows, externalizing large
  // native recipes. Select and classify those rows in one traversal. Older
  // products keep the thin native layout and their separate kind lookup.
  // Inherited get() and prefix() consume this same ordinal traversal.
  // getWithPage() keeps its raw native-page contract, rather than presenting
  // a reading wire page as a differently encoded native layout page.
  override async *range(...args: Parameters<LogicalRange<LogicalLayoutRecord>["range"]>) {
    if (this.input) for await (const row of this.input.range(...args)) yield this.decode(row);
    else for await (const row of super.range(...args)) yield this.place(row);
  }
  override async *byExtent(...args: Parameters<LogicalRange<LogicalLayoutRecord>["byExtent"]>) {
    if (this.input) for await (const row of this.input.byExtent(...args)) yield this.decode(row);
    else for await (const row of super.byExtent(...args)) yield this.place(row);
  }
  override async locate(...args: Parameters<LogicalRange<LogicalLayoutRecord>["locate"]>) {
    return this.input
      ? this.decode(await this.input.locate(...args))
      : this.place(await super.locate(...args));
  }
  override extent(...args: Parameters<LogicalRange<LogicalLayoutRecord>["extent"]>) {
    return this.input ? this.input.extent(...args) : super.extent(...args);
  }
}
type Child = { node: string | LogicalDocumentNode; key: string };
type FlowPosition = { flow: LogicalDocumentNode; from: number; to: number };
export type LogicalDocumentPosition = FlowPosition & { target: LogicalDocumentNode };
/** A completed component borrows its original directories, while the outer
 * document continues to own state, ancestor paths and placed coordinates. */
export type LogicalDocumentReadScope = {
  source: LogicalDocument;
  owner: string;
  from: number;
  localFrom: number;
  count: number;
  shardOffset?: number;
};
const pendingComponentScopes = new SharedReads<LogicalDocumentReadScope | null>();
/** Authored owner aliases and source members are independent address spaces.
 * Neither a projected ordinal nor a mounted DOM instance is a logical ID. */
export type LogicalReadingAddress =
  { kind: "owner"; id: string } | { kind: "source-member"; source: string; key: string };
export type LogicalNavigationReceipt = {
  root: string;
  target: LogicalDocumentNode;
  anchor: LogicalRangeAnchor;
};
const navigationReceiptKey = (root: string, id: string) => `logical-navigation:${root}:${id}`;
/** The current paginated navigation rows share the existing byte budget.
 * They hold native target facts, never a second all-document address table. */
export function rememberLogicalNavigationReceipt(id: string, receipt: LogicalNavigationReceipt) {
  const key = navigationReceiptKey(receipt.root, id);
  logicalDirectoryCache.putValue(key, receipt, (key.length + JSON.stringify(receipt).length) * 2);
}
type Manifest = {
  version: 1 | 2;
  root: string;
  index: LogicalAddressIndex;
  bodies?: LogicalAddressIndex;
  shardPositions?: LogicalAddressIndex | RangePositionsV1;
  flowPositions?: RangePositionsV1;
  layoutCoordinates?: "range/1";
  nodes: number;
  shards: number;
  flow?: LogicalRangeRef;
  content?: LogicalRangeRef;
  positions?: LogicalAddressIndex;
  locations?: LogicalAddressIndex;
  layout?: LogicalRangeRef;
  textLayout?: LogicalRangeRef;
  sourceMembers?: LogicalSourceMembersReference;
  geometry?: LogicalRangeRef;
  nativeText?: 1;
  nativeWindow?: 1;
  presentationText?: 1;
  headings?: LogicalRangeRef;
};
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** The same generation owns hierarchy and owner addresses. Native HTML is a
 * compatibility projection of this directory; a missing mounted node does not
 * remove its identity or parent relationship. Decoded pages remain budgeted
 * by the ordinary resource/range caches, not another full-document Map. */
export class LogicalDocument {
  readonly addresses: LogicalReferences;
  readonly bodies: LogicalNodeBodies | null;
  readonly shardPositions: LogicalAddresses | LogicalRangePositions | null;
  readonly flowPositions: LogicalRangePositions | null;
  readonly positions: LogicalAddresses | null;
  readonly locations: LogicalAddresses | null;
  readonly layout: LogicalRange<LogicalLayoutRecord> | null;
  readonly textLayout: LogicalRange<LogicalLayoutRecord> | null;
  private readingPaths: PreparedDocumentPaths | undefined;
  readonly sourceMembers: LogicalSourceMembers | null;
  constructor(
    readonly manifest: Manifest,
    private base = document.baseURI,
    private directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    if (
      ![1, 2].includes(manifest.version) ||
      !hash(manifest.root) ||
      !Number.isSafeInteger(manifest.nodes) ||
      manifest.nodes < 1 ||
      !Number.isSafeInteger(manifest.shards) ||
      manifest.shards < 0 ||
      (manifest.flow !== undefined && !isLogicalRangeRef(manifest.flow)) ||
      (manifest.content !== undefined &&
        (!isLogicalRangeRef(manifest.content) || manifest.content.count !== manifest.shards)) ||
      (manifest.headings !== undefined && !isLogicalRangeRef(manifest.headings)) ||
      (manifest.layout !== undefined &&
        (!isLogicalRangeRef(manifest.layout) || manifest.layout.extent !== manifest.flow?.count)) ||
      (manifest.textLayout !== undefined &&
        (!isLogicalRangeRef(manifest.textLayout) || manifest.textLayout.extent !== manifest.flow?.count)) ||
      (manifest.geometry !== undefined &&
        (!isLogicalRangeRef(manifest.geometry) || manifest.geometry.count !== manifest.layout?.count)) ||
      (manifest.version === 2 &&
        (manifest.index.kind !== "reference" ||
          manifest.layoutCoordinates !== "range/1" ||
          manifest.flowPositions?.root.digest !== manifest.flow?.digest ||
          !manifest.flowPositions ||
          (manifest.content &&
            (!manifest.shardPositions ||
              !("version" in manifest.shardPositions) ||
              manifest.shardPositions.root.digest !== manifest.content.digest))))
    )
      throw Error("逻辑文档入口无效");
    this.addresses = new LogicalReferences(manifest.index, base, directory);
    this.bodies = manifest.bodies ? new LogicalNodeBodies(manifest.bodies, base, directory) : null;
    this.shardPositions = manifest.shardPositions
      ? "version" in manifest.shardPositions
        ? new LogicalRangePositions(manifest.shardPositions, base, directory)
        : new LogicalAddresses(manifest.shardPositions, base, directory)
      : null;
    this.flowPositions = manifest.flowPositions
      ? new LogicalRangePositions(manifest.flowPositions, base, directory)
      : null;
    this.positions = manifest.positions ? new LogicalAddresses(manifest.positions, base, directory) : null;
    this.locations = manifest.locations ? new LogicalAddresses(manifest.locations, base, directory) : null;
    this.layout = manifest.layout ? new LogicalLayoutRange(manifest.layout, base, directory) : null;
    this.textLayout = manifest.textLayout
      ? new LogicalLayoutRange(manifest.textLayout, base, directory)
      : this.layout;
    this.sourceMembers = manifest.sourceMembers
      ? new LogicalSourceMembers(
          this,
          manifest.sourceMembers,
          manifest.sourceMembers.index
            ? new LogicalAddresses(manifest.sourceMembers.index, base, directory)
            : null,
          manifest.sourceMembers.nodes
            ? new LogicalAddresses(manifest.sourceMembers.nodes, base, directory)
            : null,
        )
      : null;
  }
  async read(
    reference: string | LogicalDocumentNode,
    signal: AbortSignal,
    scope?: LogicalDocumentReadScope,
    paths?: LogicalDocumentPaths,
    observe?: LogicalWindowPreparation["observe"],
  ): Promise<LogicalDocumentNode> {
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    if (scope === undefined && typeof reference !== "string") scope = this.readScopeFor(reference.key, paths);
    const node = await this.readDescriptor(reference, signal, scope, observe);
    const placed = await this.placeNode(node, signal, scope, paths, observe);
    signal.throwIfAborted();
    prepared?.nodes.set(placed.key, placed);
    return placed;
  }
  private async readDescriptor(
    reference: string | LogicalDocumentNode,
    signal: AbortSignal,
    scope?: LogicalDocumentReadScope,
    observe?: LogicalWindowPreparation["observe"],
  ): Promise<LogicalDocumentNode> {
    signal.throwIfAborted();
    const started = observe ? performance.now() : 0;
    if (typeof reference === "string" && !hash(reference)) throw Error("逻辑节点引用无效");
    const known =
      typeof reference === "string" && logicalDirectoryCache.getValue<LogicalDocumentNode>(reference);
    if (known) {
      this.retainNodeIdentity(known, reference);
      if (scope) this.bindReadScope(known.key, scope);
      observe?.("descriptor-cache", performance.now() - started);
      return known;
    }
    if (scope) {
      const node = await scope.source.readDescriptor(reference, signal);
      this.retainNodeIdentity(node, reference);
      this.bindReadScope(node.key, scope);
      observe?.("descriptor-scope", performance.now() - started);
      return node;
    }
    // Inline descriptors and the body directory retain their authenticated
    // byte spelling. Older generations and large bodies keep standalone CAS.
    let wire: string | null = null;
    if (typeof reference === "string") {
      if (this.bodies && reference !== this.manifest.root) {
        const body = await this.bodies.get(reference, signal);
        if (typeof body === "string") wire = await this.content(logicalAddressFile(body), body, signal);
        else if (body) {
          const [page, slot, count] = body;
          wire = await this.range<string>(
            { file: logicalAddressFile(page), digest: page, count, extent: count },
            true,
          ).get(slot, signal);
        }
      } else wire = await this.content(logicalAddressFile(reference), reference, signal);
      if (wire === null) throw Error("逻辑节点正文缺失");
    }
    const node =
      wire === null ? (reference as LogicalDocumentNode) : (JSON.parse(wire) as LogicalDocumentNode);
    if (
      node.version !== 1 ||
      node.kind !== "logical-node" ||
      !hash(node.key) ||
      !(node.parent === null || hash(node.parent)) ||
      !isLogicalRangeRef(node.children) ||
      !isLogicalRangeRef(node.aliases) ||
      !Number.isSafeInteger(node.shards) ||
      node.shards < 0 ||
      (node.span !== undefined &&
        (!Number.isSafeInteger(node.span.count) ||
          node.span.count < 1 ||
          node.span.count > (this.manifest.flow?.count ?? 0))) ||
      (node.shard !== undefined &&
        (!Number.isSafeInteger(node.shard) || node.shard < 0 || node.shard >= this.manifest.shards)) ||
      (node.marker !== undefined &&
        (!Number.isSafeInteger(node.marker.from) ||
          !Number.isSafeInteger(node.marker.to) ||
          node.marker.from < 0 ||
          node.marker.to <= node.marker.from ||
          node.marker.to > (node.span?.count ?? 0)))
    )
      throw Error("逻辑节点与当前文档不一致");
    // Parent paths recur for adjacent paragraphs, control support and geometry
    // lookups. Keep their parsed descriptors in the same byte budget as range
    // pages, so inline fields retain their verified identities between walks.
    if (typeof reference === "string") logicalDirectoryCache.putValue(reference, node, wire!.length * 2);
    this.retainNodeIdentity(node, reference);
    observe?.(
      typeof reference === "string" ? "descriptor-global" : "descriptor-inline",
      performance.now() - started,
    );
    return node;
  }
  private async placeNode(
    node: LogicalDocumentNode,
    signal: AbortSignal,
    scope?: LogicalDocumentReadScope,
    paths?: LogicalDocumentPaths,
    observe?: LogicalWindowPreparation["observe"],
  ): Promise<LogicalDocumentNode> {
    if (node.type !== "shard" || !this.shardPositions) return node;
    scope ??= this.readScopeFor(node.key, paths);
    const started = observe ? performance.now() : 0;
    const prepared = paths && preparationPaths.get(paths),
      receipt = prepared?.shards.get(node.key) ?? this.readingPaths?.shards.get(node.key);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    if (receipt && canonical(node) === receipt.node) {
      observe?.("placement-receipt", performance.now() - started);
      return { ...node, shard: receipt.ordinal };
    }
    if (receipt) observe?.("placement-receipt-miss", 0);
    const local = scope
        ? await scope.source.shardPositions?.get(logicalNodeAddress("node", node.key), signal)
        : null,
      ordinal = scope
        ? local == null
          ? null
          : local + (await this.readScopeShardOffset(scope, signal))
        : await this.shardPositions.get(logicalNodeAddress("node", node.key), signal);
    if (ordinal === null || ordinal >= this.manifest.shards) throw Error("逻辑分片放置缺失");
    observe?.(scope ? "placement-scope" : "placement-global", performance.now() - started);
    // The shared byte cache owns the immutable body. This invocation owns its
    // current ordinal; another generation must never inherit a placed clone.
    return node.shard === ordinal ? node : { ...node, shard: ordinal };
  }
  private retainNodeIdentity(node: LogicalDocumentNode, reference: string | LogicalDocumentNode): void {
    // A forward range walk already authenticated this node's identity. Reuse
    // that receipt when a later fold/owner walk follows the same parent key,
    // rather than resolving its radix address again. CAS-backed descriptors
    // keep only their reference here; inline descriptors share the same budget.
    const address = this.nodeCacheKey(node.key),
      value = typeof reference === "string" ? reference : node;
    if (logicalDirectoryCache.getValue<string | LogicalDocumentNode>(address) !== value)
      logicalDirectoryCache.putValue(
        address,
        value,
        (address.length + (typeof value === "string" ? value.length : JSON.stringify(value).length)) * 2,
      );
  }
  private nodeCacheKey(key: string): string {
    return `logical-node:${this.manifest.root}:${key}`;
  }
  private readScopeKey(owner: string): string {
    return `logical-component-scope:${this.manifest.root}:${this.directory?.identity ?? this.base}:${owner}`;
  }
  private bindReadScope(key: string, scope: LogicalDocumentReadScope, paths?: LogicalDocumentPaths): void {
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    prepared?.scopes.set(key, scope);
    const address = `logical-component-owner:${this.manifest.root}:${key}`;
    logicalDirectoryCache.putValue(address, scope.owner, (address.length + scope.owner.length) * 2);
  }
  private readScopeFor(key: string, paths?: LogicalDocumentPaths): LogicalDocumentReadScope | undefined {
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    const current = prepared?.scopes.get(key) ?? this.readingPaths?.scopes.get(key);
    if (current) {
      prepared?.scopes.set(key, current);
      return current;
    }
    const owner = logicalDirectoryCache.getValue<string>(
      `logical-component-owner:${this.manifest.root}:${key}`,
    );
    const scope = owner
      ? logicalDirectoryCache.getValue<LogicalDocumentReadScope>(this.readScopeKey(owner))
      : undefined;
    if (scope) prepared?.scopes.set(key, scope);
    return scope;
  }
  private async localReadDocument(
    body: string,
    root: string,
    signal: AbortSignal,
    prepared?: PreparedDocumentPaths,
  ): Promise<PreparedLocalDocument> {
    const load = async (signal: AbortSignal) => {
      const wire = await this.content(logicalAddressFile(body), body, signal),
        source = new LogicalDocument(JSON.parse(wire), this.base, this.directory);
      if (source.manifest.version !== 2 || source.manifest.root !== root)
        throw Error("组件局部目录与挂载组不一致");
      const node = await source.readDescriptor(root, signal);
      if (!node.span || node.span.count !== source.manifest.flow?.count)
        throw Error("组件局部根与正文范围不一致");
      signal.throwIfAborted();
      const content = source.manifest.content,
        sole =
          node.type === "shard" && content?.inline && content.count === 1
            ? source.range<Child>(content).peek(content)?.rows?.[0]?.value
            : undefined,
        rootOrdinal =
          node.type === "shard"
            ? sole?.key === node.key && sole.node === root
              ? 0
              : await source.shardPositions?.get(logicalNodeAddress("node", node.key), signal)
            : undefined,
        rootNode = canonical(node)!,
        value = {
          source,
          bytes: (wire.length + rootNode.length) * 2,
          root: node,
          rootNode,
          ...(rootOrdinal == null ? {} : { rootOrdinal }),
        };
      if (
        node.type === "shard" &&
        (rootOrdinal == null || rootOrdinal < 0 || rootOrdinal >= source.manifest.shards)
      )
        throw Error("逻辑分片放置缺失");
      prepared?.documents.set(body, value);
      return value;
    };
    // Local sources and their flow/shard placement belong to this parent
    // generation. Borrow only a requested body from its still-mounted window.
    const document =
      prepared?.documents.get(body) ??
      (prepared ? this.readingPaths?.documents.get(body) : undefined) ??
      (prepared ? await prepared.pendingDocuments.read(body, signal, load) : await load(signal));
    if (document.source.manifest.root !== root) throw Error("组件局部目录与挂载组不一致");
    prepared?.documents.set(body, document);
    return document;
  }
  async componentReadScope(
    owner: LogicalDocumentNode,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<LogicalDocumentReadScope | null> {
    signal.throwIfAborted();
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    const address = this.readScopeKey(owner.key),
      scoped = this.readScopeFor(owner.key, paths),
      known =
        scoped?.owner === owner.key
          ? scoped
          : logicalDirectoryCache.getValue<LogicalDocumentReadScope>(address);
    if (known) {
      this.bindReadScope(owner.key, known, paths);
      return known;
    }
    const scope = await pendingComponentScopes.read(address, signal, async (signal) => {
      const group = (await this.directory?.mountGroups([owner.key], signal))?.[0];
      if (!group?.document) return null;
      const document = await this.localReadDocument(group.document, group.root, signal, prepared),
        { source } = document;
      const local = await this.localReadOwner(owner, document, signal);
      const [placed, origin] = await Promise.all([
        this.position(owner, signal, paths),
        this.localReadPosition(local, document, signal),
      ]);
      const scope: LogicalDocumentReadScope = {
        source,
        owner: owner.key,
        from: placed.from,
        localFrom: origin.from,
        count: local.span!.count,
        ...(document.shardOffset === undefined ? {} : { shardOffset: document.shardOffset }),
      };
      signal.throwIfAborted();
      logicalDirectoryCache.putValue(address, scope, address.length * 2 + document.bytes + 512);
      this.bindReadScope(owner.key, scope);
      return scope;
    });
    if (scope) this.bindReadScope(owner.key, scope, paths);
    return scope;
  }
  private async localReadOwner(
    owner: LogicalDocumentNode,
    document: PreparedLocalDocument,
    signal: AbortSignal,
  ): Promise<LogicalDocumentNode> {
    const local = await document.source.node(owner.key, signal);
    if (
      local.key !== owner.key ||
      local.type !== owner.type ||
      local.tag !== owner.tag ||
      !local.span ||
      local.span.count !== owner.span?.count ||
      local.children.digest !== owner.children.digest ||
      local.attributes?.digest !== owner.attributes?.digest
    )
      throw Error("组件局部目录与当前正文不一致");
    return local;
  }
  private async localReadPosition(
    local: LogicalDocumentNode,
    document: PreparedLocalDocument,
    signal: AbortSignal,
  ): Promise<FlowPosition> {
    if (!document.source.flowPositions) return document.source.position(local, signal);
    const from =
      local.key === document.root.key
        ? 0
        : await document.source.flowPositions.get(logicalNodeAddress("node", local.key), signal);
    if (from === null) throw Error("局部正文范围锚点缺失");
    return document.source.retainPosition(local, from);
  }
  /** A completed row names its local source. Only its current scope origin
   * belongs to the page; navigation never prepares the row's payload closure. */
  private async positionInReadGroup(
    owner: LogicalDocumentNode,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<FlowPosition | null> {
    if (
      !this.flowPositions ||
      !this.manifest.flow ||
      !this.directory?.hasFlowPlacements(this.manifest.flow.digest)
    )
      return null;
    const group = (
      await this.directory.mountGroups([owner.key], signal, false, {
        metadataOnly: true,
      })
    )[0];
    if (!group?.document) return null;
    const prepared = paths && preparationPaths.get(paths),
      [document, placement] = await Promise.all([
        this.localReadDocument(group.document, group.root, signal, prepared),
        this.directory.scopeFlowPlacement(group.document, signal),
      ]);
    if (!placement) return null;
    if (!document.source.flowPositions) return null;
    const { source } = document,
      local = await this.localReadOwner(owner, document, signal),
      count = source.manifest.flow!.count,
      origin = await this.localReadPosition(local, document, signal),
      { root, ordinal } = placement;
    if (
      root !== this.manifest.flow.digest ||
      ordinal > this.manifest.flow.count - count ||
      origin.from < 0 ||
      origin.to > count ||
      origin.to - origin.from !== owner.span!.count ||
      (document.from !== undefined && document.from !== ordinal)
    )
      throw Error("来源局部目录与当前正文放置不一致");
    if (group.textLayout) {
      const { root, record, from, extent } = group.textLayout,
        reference =
          owner.key === document.root.key
            ? source.manifest.root
            : (await source.addresses.locate(logicalNodeAddress("node", owner.key), signal))?.reference;
      if (
        root !== source.manifest.textLayout?.digest ||
        record.key !== owner.key ||
        record.node !== reference ||
        from !== origin.from ||
        extent !== origin.to - origin.from
      )
        throw Error("读取组与当前局部原生排版不一致");
      prepared?.textLayouts.set(owner.key, {
        ...record,
        from: ordinal + origin.from,
        to: ordinal + origin.to,
      });
    }
    document.from = ordinal;
    const scope: LogicalDocumentReadScope = {
        source,
        owner: owner.key,
        from: ordinal + origin.from,
        localFrom: origin.from,
        count: owner.span!.count,
        ...(document.shardOffset === undefined ? {} : { shardOffset: document.shardOffset }),
      },
      address = this.readScopeKey(owner.key);
    signal.throwIfAborted();
    logicalDirectoryCache.putValue(address, scope, address.length * 2 + document.bytes + 512);
    this.bindReadScope(owner.key, scope, paths);
    const position = this.retainPosition(owner, scope.from);
    prepared?.positions.set(owner.key, { from: position.from, to: position.to });
    return position;
  }
  async positionManyInScope(
    targets: readonly LogicalDocumentNode[],
    scope: LogicalDocumentReadScope,
    signal: AbortSignal,
  ): Promise<LogicalDocumentPosition[]> {
    const positions = await scope.source.positionMany(targets, signal);
    return positions.map((position, at) => {
      if (position.from < scope.localFrom || position.to > scope.localFrom + scope.count)
        throw Error("组件记录超出已认证的局部范围");
      const placed = this.retainPosition(targets[at], scope.from + position.from - scope.localFrom);
      return { ...placed, target: targets[at] };
    });
  }
  private async readScopeShardOffset(scope: LogicalDocumentReadScope, signal: AbortSignal): Promise<number> {
    if (scope.shardOffset !== undefined) return scope.shardOffset;
    // Only a completed scalar is shared. Each caller owns its cancellation;
    // the underlying directory/resource readers already coalesce their work.
    const first = await scope.source.shard(0, signal),
      ordinal = await this.shardPositions?.get(logicalNodeAddress("node", first.key), signal);
    if (ordinal == null || ordinal + scope.source.manifest.shards > this.manifest.shards)
      throw Error("组件分片与当前正文不一致");
    signal.throwIfAborted();
    return (scope.shardOffset = ordinal);
  }
  async resolve(
    id: string,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
    observe?: AddressPreparationObserver,
  ): Promise<LogicalDocumentNode | null> {
    if (this.manifest.version === 2 && /^airi-shard-(0|[1-9]\d*)$/u.test(id)) {
      const ordinal = Number(id.slice("airi-shard-".length));
      return Number.isSafeInteger(ordinal) && ordinal < this.manifest.shards
        ? this.shard(ordinal, signal, paths)
        : null;
    }
    return this.resolveAddress(logicalNodeAddress("id", id), signal, paths, observe);
  }
  /** Context phase controls address members of their already authenticated
   * contribution. Keep the same aliases while using that local directory;
   * foreign or older references retain the document-wide resolution path. */
  async resolveWithin(
    owner: LogicalDocumentNode,
    id: string,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<LogicalDocumentNode | null> {
    const scope = this.readScopeFor(owner.key, paths);
    if (!scope || scope.source.manifest.root === this.manifest.root) return this.resolve(id, signal, paths);
    const local = await scope.source.resolve(id, signal);
    if (!local) return this.resolve(id, signal, paths);
    const node = await this.read(local, signal, scope, paths),
      [position] = await this.positionManyInScope([node], scope, signal),
      prepared = paths && preparationPaths.get(paths);
    if (prepared) {
      this.bindReadScope(node.key, scope, paths);
      prepared.nodes.set(node.key, node);
      prepared.positions.set(node.key, { from: position.from, to: position.to });
    }
    return node;
  }
  async sourceMember(
    source: string,
    key: string,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
    observe?: AddressPreparationObserver,
  ): Promise<LogicalDocumentNode | null> {
    return this.resolveAddress(logicalSourceMemberAddress(source, key), signal, paths, observe);
  }
  private async resolveAddress(
    address: string,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
    observe?: AddressPreparationObserver,
  ): Promise<LogicalDocumentNode | null> {
    const started = observe ? performance.now() : 0;
    observe?.("locate");
    let location;
    try {
      location = await this.addresses.locate(address, signal);
    } finally {
      observe?.("locate", performance.now() - started);
    }
    if (location === null) return null;
    const readStarted = observe ? performance.now() : 0;
    observe?.("read");
    let node;
    try {
      node = await this.read(location.reference, signal, undefined, paths);
    } finally {
      observe?.("read", performance.now() - readStarted);
    }
    if (location.from !== null) this.retainPosition(node, location.from);
    return node;
  }
  /** An alias may name a fragment inside a closed unit. Its address survives
   * eviction, while the enclosing flow node supplies document order. */
  async location(id: string, signal: AbortSignal) {
    return this.readingLocation({ kind: "owner", id }, signal);
  }
  async readingLocation(
    address: LogicalReadingAddress,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
    observe?: AddressPreparationObserver,
  ) {
    const receipt =
      address.kind === "owner" && this.flowPositions
        ? logicalDirectoryCache.getValue<LogicalNavigationReceipt>(
            navigationReceiptKey(this.manifest.root, address.id),
          )
        : undefined;
    const readStarted = observe ? performance.now() : 0;
    if (receipt) observe?.("read");
    const target = receipt
      ? await this.read(receipt.target, signal, undefined, paths)
      : address.kind === "owner"
        ? await this.resolve(address.id, signal, paths, observe)
        : await this.sourceMember(address.source, address.key, signal, paths, observe);
    if (receipt) observe?.("read", performance.now() - readStarted);
    if (!target) return null;
    const started = observe ? performance.now() : 0;
    observe?.("position");
    try {
      const position = receipt
          ? {
              ...this.retainPosition(target, await this.flowPositions!.positionOf(receipt.anchor, signal)),
              target,
            }
          : await this.position(target, signal, paths),
        prepared = paths && preparationPaths.get(paths);
      signal.throwIfAborted();
      if (prepared) {
        prepared.nodes.set(target.key, target);
        prepared.nodes.set(position.flow.key, position.flow);
        prepared.positions.set(position.flow.key, { from: position.from, to: position.to });
      }
      return position;
    } finally {
      observe?.("position", performance.now() - started);
    }
  }
  /** Compatibility renderers still mount a physical delivery. Native owner
   * addresses now name the exact paragraph, so locate its delivery ancestor
   * without changing those addresses back to a whole-shard alias. */
  async shardForOwner(id: string, signal: AbortSignal): Promise<number | null> {
    const target = await this.resolve(id, signal);
    if (!target) return null;
    if (target.shard !== undefined) return target.shard;
    for await (const parent of this.ancestors(target, signal))
      if (parent.shard !== undefined) return parent.shard;
    return null;
  }
  private retainPosition(flow: LogicalDocumentNode, from: number): FlowPosition {
    const to = from + (flow.span?.count ?? 0);
    if (
      !flow.span ||
      !Number.isSafeInteger(from) ||
      from < 0 ||
      !Number.isSafeInteger(to) ||
      to > (this.manifest.flow?.count ?? 0)
    )
      throw Error("逻辑正文坐标与当前版本不一致");
    const key = `logical-position:${this.manifest.root}:${flow.key}`,
      value = { from, to };
    // Keep E's scalar coordinate accounting, including B's direct addresses.
    // The active window owns necessary descriptors; this budget is no second
    // collection of complete ancestor bodies.
    logicalDirectoryCache.putValue(key, value, key.length * 2 + JSON.stringify(value).length * 2);
    return { flow, ...value };
  }
  /** Resolve only the caller's current descriptor batch. The range-position
   * reader keeps its ordinary authenticated leaf and parent walk; repeated
   * paths and older generations still use position() below. */
  async positionMany(
    targets: readonly LogicalDocumentNode[],
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<LogicalDocumentPosition[]> {
    signal.throwIfAborted();
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    if (this.flowPositions) {
      const missing = new Map<string, LogicalDocumentNode>();
      for (const node of targets) {
        if (!node.span) continue;
        const known =
          prepared?.positions.get(node.key) ??
          this.readingPaths?.positions.get(node.key) ??
          logicalDirectoryCache.getValue<LogicalDocumentInterval>(
            `logical-position:${this.manifest.root}:${node.key}`,
          );
        if (!known) missing.set(logicalNodeAddress("node", node.key), node);
      }
      if (missing.size) {
        const positions = await this.flowPositions.getMany(missing.keys(), signal);
        signal.throwIfAborted();
        for (const [key, node] of missing) {
          const from = positions.get(key);
          if (from === undefined)
            throw Error(
              "逻辑正文范围锚点缺失 " +
                JSON.stringify({
                  root: this.manifest.root,
                  content: this.manifest.content?.digest,
                  flowRoot: this.manifest.flow?.digest,
                  flow: node.key,
                  target: node.key,
                }),
            );
          this.retainPosition(node, from);
        }
      }
    }
    const positions = await Promise.allSettled(targets.map((node) => this.position(node, signal, paths)));
    signal.throwIfAborted();
    return positions.map((position) => {
      if (position.status === "rejected") throw position.reason;
      return position.value;
    });
  }
  async position(
    target: LogicalDocumentNode,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<LogicalDocumentPosition> {
    signal.throwIfAborted();
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    const key = (node: LogicalDocumentNode) => `logical-position:${this.manifest.root}:${node.key}`,
      known =
        prepared?.positions.get(target.key) ??
        this.readingPaths?.positions.get(target.key) ??
        logicalDirectoryCache.getValue<LogicalDocumentInterval>(key(target));
    if (known && target.span) return { ...known, flow: target, target };
    let flow = target;
    if (!flow.span)
      for await (const ancestor of this.ancestors(target, signal, paths))
        if (ancestor.span) {
          flow = ancestor;
          break;
        }
    if (!flow.span) throw Error("逻辑地址没有正文位置");
    const flowKnown =
      prepared?.positions.get(flow.key) ??
      this.readingPaths?.positions.get(flow.key) ??
      logicalDirectoryCache.getValue<LogicalDocumentInterval>(key(flow));
    if (flowKnown) return { ...flowKnown, flow, target };
    if (this.flowPositions) {
      // This document already owns the current placement, as positionMany()
      // does above. A borrowed component scope must not send cold navigation
      // back through its local physical directory and another placement walk.
      const from = await this.flowPositions.get(logicalNodeAddress("node", flow.key), signal);
      if (from === null)
        throw Error(
          "逻辑正文范围锚点缺失 " +
            JSON.stringify({
              root: this.manifest.root,
              content: this.manifest.content?.digest,
              flowRoot: this.manifest.flow?.digest,
              flow: flow.key,
              target: target.key,
            }),
        );
      return { ...this.retainPosition(flow, from), target };
    }
    const scope = this.readScopeFor(flow.key, paths);
    if (scope && scope.source.manifest.root !== this.manifest.root) {
      const [position] = await this.positionManyInScope([flow], scope, signal);
      prepared?.positions.set(flow.key, { from: position.from, to: position.to });
      return { ...position, target };
    }
    const localPosition = await this.positionInReadGroup(flow, signal, paths);
    if (localPosition) return { ...localPosition, target };
    if (this.manifest.index.kind === "location") {
      const location = await this.addresses.locate(logicalNodeAddress("node", flow.key), signal);
      if (location === null || location.from === null) throw Error("逻辑正文坐标缺失");
      const addressed = await this.read(location.reference, signal);
      if (
        addressed.key !== flow.key ||
        addressed.parent !== flow.parent ||
        addressed.span?.count !== flow.span.count
      )
        throw Error("逻辑正文坐标与节点不一致");
      return { ...this.retainPosition(addressed, location.from), target };
    }
    if (this.locations) {
      const from = await this.locations.get(flow.key, signal);
      if (from === null) throw Error("逻辑正文坐标缺失");
      return { ...this.retainPosition(flow, from), target };
    }
    let from = 0,
      cursor = flow;
    const path = [{ node: flow, offset: 0 }],
      seen = new Set([flow.key]);
    while (cursor.parent !== null) {
      if (seen.has(cursor.parent)) throw Error("逻辑文档祖先形成循环");
      seen.add(cursor.parent);
      // Both immutable addresses are already known. Resolve the parent and
      // its child slot together, then verify their ordinary range relation.
      const [parent, slot] = await Promise.all([
        this.node(cursor.parent, signal, paths),
        this.positions?.get(cursor.key, signal),
      ]);
      if (slot === null || slot === undefined) throw Error("逻辑正文位置目录缺失");
      let found = false;
      for await (const row of this.range<Child>(parent.children).range(slot, slot + 1, signal)) {
        if (row.value.key !== cursor.key || row.extent !== cursor.span?.count)
          throw Error("逻辑正文位置与父节点不一致");
        from += row.start;
        found = true;
      }
      if (!found) throw Error("逻辑正文位置不存在");
      const known =
        prepared?.positions.get(parent.key) ??
        this.readingPaths?.positions.get(parent.key) ??
        logicalDirectoryCache.getValue<LogicalDocumentInterval>(key(parent));
      if (known) {
        from += known.from;
        break;
      }
      path.push({ node: parent, offset: from });
      cursor = parent;
    }
    signal.throwIfAborted();
    // These are coordinates in one authenticated immutable generation. Keep
    // only budgeted results and the ancestors already traversed; adjacent
    // targets can stop at a known parent instead of decoding its full radix
    // paths again. Store coordinates alone: retaining another full descriptor
    // for every parent would evict the very path this cache is meant to reuse.
    // An eviction simply returns to the verified directory walk.
    for (const { node, offset } of path) {
      const value = { from: from - offset, to: from - offset + node.span!.count },
        address = key(node);
      logicalDirectoryCache.putValue(address, value, address.length * 2 + JSON.stringify(value).length * 2);
    }
    return { target, flow, from, to: from + flow.span.count };
  }
  async prepare(from: number, to: number, signal: AbortSignal): Promise<HTMLElement> {
    return this.prepareRanges([{ from, to }], signal);
  }
  async prepareRanges(
    ranges: LogicalDocumentInterval[],
    signal: AbortSignal,
    options?: LogicalWindowPreparation,
  ): Promise<HTMLElement> {
    if (options?.paths && options.paths.root !== this.manifest.root)
      throw Error("逻辑准备路径不属于当前文档");
    const prepared = options?.paths && preparationPaths.get(options.paths),
      compiled = prepared?.compiled;
    if (prepared && compiled && coversRanges(compiled.ranges, mergeLogicalDocumentIntervals(ranges))) {
      const { prepareCompiledReadingView } = await import("../reading/windows/compiled-reading-view");
      let selected = compiled;
      if (options?.readingUnitKeys) {
        const entries: CompiledReadingPreparation["entries"] = new Map();
        for (const key of options.readingUnitKeys) {
          const unit = prepared.readingUnits.get(key);
          if (!unit) throw Error("局部阅读安装缺少已准备片段");
          for (const [key, entry] of unit) {
            const prior = entries.get(key);
            if (!prior || (prior.shell && !entry.shell)) entries.set(key, entry);
          }
        }
        selected = { ...compiled, entries };
      }
      return prepareCompiledReadingView(this, selected, ranges, signal, options);
    }
    const { prepareLogicalDocumentRanges } = await import("./logical-document-view");
    signal.throwIfAborted();
    return prepareLogicalDocumentRanges(this, ranges, signal, options);
  }
  async prepareReading(from: number, to: number, signal: AbortSignal): Promise<HTMLElement> {
    const bounds = await this.readingBounds(from, to, signal);
    return this.prepareReadingRanges([bounds], signal);
  }
  async prepareReadingRanges(
    ranges: LogicalDocumentInterval[],
    signal: AbortSignal,
    options?: LogicalWindowPreparation,
  ): Promise<HTMLElement> {
    const paths = options?.paths ?? this.createReadPaths();
    const selection = await this.prepareReadingPaths(ranges, signal, paths, options?.componentShells);
    return this.prepareRanges(selection.ranges, signal, {
      ...options,
      paths,
      shells: [...(options?.shells ?? []), ...selection.shells],
    });
  }
  /** Navigation and native rendering consume the same completed path facts. */
  async prepareReadingPaths(
    ranges: LogicalDocumentInterval[],
    signal: AbortSignal,
    paths: LogicalDocumentPaths,
    componentShells = false,
  ) {
    let selection: {
      ranges: LogicalDocumentInterval[];
      shells: { key: string; from: number; to: number }[];
    } | null = null;
    if (this.layout) {
      const rows = new Map<string, LogicalLayoutRecord & { ordinal: number }>();
      for (const range of mergeLogicalDocumentIntervals(ranges))
        for await (const row of this.layout.byExtent(range.from, range.to, signal))
          rows.set(row.value.key, { ...row.value, ordinal: row.ordinal });
      selection = await this.prepareReadingUnits(rows.values(), signal, paths);
    }
    if (!selection) {
      const { logicalReadingRanges } = await import("./body/logical-reading-ranges");
      selection = await logicalReadingRanges(this, ranges, signal, componentShells, paths);
    }
    return selection;
  }
  /** Presentation shells can answer control-state discovery, but never enter
   * the authoritative node directory. A missing path keeps the native walk. */
  async prepareOwnerAncestries(input: Iterable<LogicalDocumentNode>, signal: AbortSignal) {
    type Ancestry = NonNullable<Awaited<ReturnType<LogicalDocument["preparedReadingAncestry"]>>>;
    const result = new Map<string, Ancestry>();
    signal.throwIfAborted();
    if (
      !this.layout ||
      !this.manifest.layout ||
      !this.directory?.hasReadingUnits(this.manifest.layout.digest)
    )
      return result;
    const targets = [
      ...new Map([...input].filter((node) => node.span).map((node) => [node.key, node])).values(),
    ];
    if (!targets.length) return result;
    const positions = await this.positionMany(targets, signal),
      intervals = new Map(
        targets.map((target, index) => [
          target.key,
          {
            from: positions[index].from,
            to: positions[index].to,
          },
        ]),
      ),
      selected = new Map<
        string,
        {
          row: LogicalLayoutRecord & { ordinal: number };
          targets: LogicalDocumentNode[];
        }
      >(),
      requests = targets.entries();
    const selecting = await Promise.allSettled(
      Array.from({ length: 4 }, async () => {
        for (let next = requests.next(); !next.done; next = requests.next()) {
          const [index, target] = next.value,
            location = await this.layout!.locate(positions[index].from, signal),
            known = selected.get(location.value.key);
          if (known) known.targets.push(target);
          else
            selected.set(location.value.key, {
              row: { ...location.value, ordinal: location.ordinal },
              targets: [target],
            });
        }
      }),
    );
    const selectionFailure = selecting.find((value) => value.status === "rejected");
    if (selectionFailure?.status === "rejected") throw selectionFailure.reason;
    const units = selected.values(),
      prepared = await Promise.allSettled(
        Array.from({ length: 4 }, async () => {
          for (let next = units.next(); !next.done; next = units.next()) {
            const { row, targets } = next.value,
              paths = this.createReadPaths();
            // One selected unit supplies its compiler-certified native entries,
            // recipes and control shells. Field bytes keep the ordinary 32 MiB
            // cache/SharedReads owner; this operation never creates a DOM view.
            if (!(await this.prepareReadingUnits([row], signal, paths))) continue;
            const positions = preparationPaths.get(paths)!.positions;
            for (const target of targets) {
              // Recipe ancestry needs the target's actual flow interval even
              // when that inline owner is not a separate reading entry.
              positions.set(target.key, intervals.get(target.key)!);
              const ancestry = await this.preparedReadingAncestry(target, paths, signal);
              if (ancestry) result.set(target.key, ancestry);
            }
            // Only the requested paths escape. The complete unit's preparation
            // maps are released here rather than accumulating query visit history.
          }
        }),
      );
    const failure = prepared.find((value) => value.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    signal.throwIfAborted();
    return result;
  }
  async preparedReadingAncestry(
    target: LogicalDocumentNode,
    paths: LogicalDocumentPaths,
    signal: AbortSignal,
  ) {
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const entries = prepared.compiled?.entries;
    if (!entries) return null;
    const ancestors = (key: string) => {
      const result = [],
        seen = new Set<string>();
      for (let cursor: string | null = key; cursor !== null;) {
        if (seen.has(cursor)) throw Error("逻辑文档祖先形成循环");
        seen.add(cursor);
        const entry = entries.get(cursor);
        if (!entry) return null;
        result.push({ key: entry.node.key, tag: entry.node.tag, attributes: entry.attributes ?? [] });
        cursor = entry.node.parent;
      }
      return result;
    };
    const direct = ancestors(target.key);
    if (direct) return direct;
    if (target.parent !== null) {
      const parents = ancestors(target.parent);
      if (parents)
        return [
          { key: target.key, tag: target.tag, attributes: await this.attributes(target, signal) },
          ...parents,
        ];
    }
    const position = prepared.positions.get(target.key);
    if (!position) return null;
    const { logicalDOMRecipeAncestry } = await import("./logical-dom-recipes");
    // Containment selects which already prepared recipe to inspect. Only an
    // actual keyed postorder path proves ancestry inside that complete unit.
    const owners = [...entries.values()]
      .filter(
        (entry) => entry.recipe && !entry.shell && entry.from <= position.from && entry.to >= position.to,
      )
      .sort((left, right) => left.to - left.from - (right.to - right.from));
    for (const owner of owners) {
      const parents = ancestors(owner.node.key);
      if (!parents) continue;
      const path = await logicalDOMRecipeAncestry(this, owner.recipe!, target.key, owner.node.key, signal);
      if (!path) continue;
      if (path[1]?.key !== target.parent) throw Error("逻辑目标与原生配方父级不一致");
      const internal = await Promise.all(
        path.slice(0, -1).map(async (node) => ({
          key: node.key,
          tag: node.tag,
          attributes: await this.attributes(node, signal),
        })),
      );
      return [...internal, ...parents];
    }
    return null;
  }
  async readingBounds(from: number, to: number, signal: AbortSignal): Promise<LogicalDocumentInterval> {
    if (!this.layout || from === to) return { from, to };
    const first = await this.layout.locate(from, signal),
      last = await this.layout.locate(to - 1, signal);
    return { from: first.value.from, to: last.value.to };
  }
  geometry(
    localPage?: (
      ref: LogicalRangeRef,
      signal: AbortSignal,
    ) => Promise<import("./logical-range").LogicalRangePage<{ key: string }> | null>,
  ): LogicalRange<{ key: string }> | null {
    return this.manifest.geometry
      ? new LogicalRange(this.manifest.geometry, this.base, undefined, this.directory, localPage, true)
      : null;
  }
  async attributes(
    node: Pick<LogicalDocumentNode, "attributes">,
    signal: AbortSignal,
  ): Promise<readonly LogicalDocumentAttribute[]> {
    signal.throwIfAborted();
    if (!node.attributes) return [];
    // Repeated native list/HTML shells share immutable attribute fields. Keep
    // their parsed form in the existing byte budget, across control discovery,
    // target preparation and DOM creation. A cache hit still verifies the
    // supplied range root, including an inline page's digest and aggregates.
    await this.range(node.attributes).page(node.attributes, signal);
    const key = "logical-attributes:" + node.attributes.digest,
      known = logicalDirectoryCache.getValue<readonly LogicalDocumentAttribute[]>(key);
    if (known) return known;
    let value = "";
    for await (const chunk of this.text(node.attributes, signal)) value += chunk;
    const attributes = JSON.parse(value) as readonly LogicalDocumentAttribute[];
    logicalDirectoryCache.putValue(key, attributes, (key.length + value.length) * 2);
    return attributes;
  }
  async heading(index: number, id: string, signal: AbortSignal): Promise<string | null> {
    if (!this.manifest.headings) return null;
    const row = await this.range<[string, string | LogicalRangeRef, string | LogicalRangeRef]>(
      this.manifest.headings,
    ).get(index, signal);
    if (!Array.isArray(row) || row.length !== 3 || row[0] !== id) throw Error("逻辑标题与当前版本不一致");
    if (typeof row[1] === "string") return row[1];
    let markup = "";
    for await (const chunk of this.text(row[1], signal)) markup += chunk;
    return markup;
  }
  async hasNode(key: string, signal: AbortSignal): Promise<boolean> {
    return (await this.addresses.locate(logicalNodeAddress("node", key), signal)) !== null;
  }
  async node(key: string, signal: AbortSignal, paths?: LogicalDocumentPaths): Promise<LogicalDocumentNode> {
    signal.throwIfAborted();
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    const reading = prepared?.nodes.get(key) ?? this.readingPaths?.nodes.get(key);
    if (reading) return reading;
    const known = logicalDirectoryCache.getValue<string | LogicalDocumentNode>(this.nodeCacheKey(key));
    const scope = this.readScopeFor(key, paths);
    if (known) {
      const node =
        typeof known === "string"
          ? await this.read(known, signal, scope, paths)
          : await this.placeNode(known, signal, scope, paths);
      if (node.key !== key) throw Error("逻辑节点地址不一致");
      return node;
    }
    const location = await (scope?.source.addresses ?? this.addresses).locate(
      logicalNodeAddress("node", key),
      signal,
    );
    if (location === null) throw Error("逻辑节点不在当前文档中");
    const node = await this.read(location.reference, signal, scope, paths);
    if (node.key !== key) throw Error("逻辑节点地址不一致");
    if (location.from !== null)
      this.retainPosition(node, scope ? scope.from + location.from - scope.localFrom : location.from);
    return node;
  }
  /** A mounted native control can name its existing logical ancestor path.
   * Follow only leaf child directories through the ordinary range reader;
   * their authenticated spans retain each child position in this operation.
   * A larger directory keeps the normal addressed lookup instead of scanning
   * siblings to discover an offset. */
  async nodeAlongPath(
    root: LogicalDocumentNode,
    keys: readonly string[],
    signal: AbortSignal,
    paths: LogicalDocumentPaths,
  ): Promise<LogicalDocumentNode | null> {
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const position = await this.position(root, signal, paths);
    prepared.nodes.set(root.key, root);
    prepared.positions.set(root.key, { from: position.from, to: position.to });
    let node = root;
    for (const key of keys) {
      const children = this.range<Child>(node.children),
        page = await children.page(node.children, signal);
      if (!page.rows) return null;
      let selected: LogicalDocumentInterval | undefined;
      for await (const child of children.range(0, node.children.count, signal))
        if (child.value.key === key) {
          selected = { from: child.start, to: child.start + child.extent };
          break;
        }
      if (!selected) return null;
      let found: LogicalDocumentNode | undefined;
      for await (const child of this.childrenInRanges(node, [selected], signal, paths)) {
        if (child.node.key !== key) throw Error("逻辑正文子范围关系不一致");
        found = child.node;
      }
      if (!found) return null;
      node = found;
    }
    return node;
  }
  url(file: string): string {
    return new URL(file, this.base).href;
  }
  content(file: string, digest: string, signal: AbortSignal): Promise<string> {
    return readShardContent(this.url(file), digest, signal, this.directory);
  }
  /** Classify a finite scrolling frontier without reading its payload closure.
   * Window receipts and immutable descriptor bytes take precedence. An unknown
   * older row stays an individual preparation; it never needs a global lookup
   * merely to decide whether neighbouring prose can share native layout. */
  async ordinaryReadingUnits(
    rows: readonly LogicalLayoutRecord[],
    signal: AbortSignal,
    paths: LogicalDocumentPaths,
  ): Promise<Set<string>> {
    signal.throwIfAborted();
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const ordinary = new Set<string>(),
      pending = new Map<string, LogicalLayoutRecord>(),
      classify = (row: LogicalLayoutRecord, node: LogicalDocumentNode) => {
        if (node.key !== row.key || node.span?.count !== row.to - row.from)
          throw Error("阅读单元与当前排版范围不一致");
        if (!node.component && node.presentation?.mount !== "component") ordinary.add(row.key);
      };
    for (const row of rows) {
      if (typeof row.ordinary === "boolean") {
        if (row.ordinary) ordinary.add(row.key);
        continue;
      }
      if (row.component || (row.structure && row.structure !== "list")) continue;
      const node =
        prepared.nodes.get(row.key) ??
        this.readingPaths?.nodes.get(row.key) ??
        logicalDirectoryCache.getValue<LogicalDocumentNode>(row.node);
      if (node) classify(row, node);
      else pending.set(row.key, row);
    }
    if (!pending.size) return ordinary;
    const compiled =
      this.manifest.layout &&
      (await this.directory?.readingKinds(this.manifest.layout.digest, pending.values(), signal));
    if (compiled?.size) {
      for (const [key, isOrdinary] of compiled) {
        if (isOrdinary) ordinary.add(key);
        pending.delete(key);
      }
      if (!pending.size) return ordinary;
    }
    const groups = await this.directory?.mountGroups(pending.keys(), signal, false, {
      rows: this.manifest.layout
        ? { layoutRoot: this.manifest.layout.digest, values: pending.values() }
        : undefined,
    });
    if (!groups?.length) return ordinary;
    for (const group of groups)
      if (group.reading) {
        if (group.reading.ordinary) ordinary.add(group.key);
        pending.delete(group.key);
      }
    if (!pending.size) return ordinary;
    const documents = new Map<PreparedLocalDocument, LogicalLayoutRecord[]>(),
      requested = groups.filter((group) => pending.has(group.key)).values(),
      task = new AbortController(),
      lifetime = AbortSignal.any([signal, task.signal]),
      jobs = Array.from({ length: Math.min(4, groups.length) }, async () => {
        try {
          for (const group of requested) {
            if (!group.document) continue;
            if (!prepared.documents.has(group.document) && !this.readingPaths?.documents.has(group.document))
              // Classification needs these two headers, not the component's
              // payload closure. Read them together with the producer's pack
              // hint before local admission asks for either one in sequence.
              await prepareShardContents(
                group.requests.filter(({ digest }) => digest === group.document || digest === group.root),
                lifetime,
                this.directory,
                "parallel",
                group.wholePacks,
              );
            const document = await this.localReadDocument(group.document, group.root, lifetime, prepared),
              row = pending.get(group.key)!,
              children = document.root.children,
              sole =
                children.inline && children.count === 1
                  ? document.source.range<Child>(children).peek(children)?.rows?.[0]
                  : undefined,
              child = sole?.value.node;
            // Atomic prose already carries its only child in the root's
            // authenticated inline directory. Classify that actual descriptor
            // before reopening its reverse body index for scheduling alone.
            if (
              sole &&
              child &&
              typeof child !== "string" &&
              sole.value.key === row.key &&
              child.key === row.key &&
              child.parent === document.root.key &&
              child.span?.count === sole.extent &&
              children.extent === document.root.span!.count &&
              sole.extent === row.to - row.from
            ) {
              classify(row, await document.source.readDescriptor(child, lifetime));
              continue;
            }
            const rows = documents.get(document) ?? [];
            rows.push(row);
            documents.set(document, rows);
          }
        } catch (error) {
          task.abort(error);
          throw error;
        }
      });
    try {
      await Promise.all(jobs);
      const selected = documents.entries();
      jobs.push(
        ...Array.from({ length: Math.min(4, documents.size) }, async () => {
          try {
            for (const [document, rows] of selected) {
              await document.source.prepareDescriptors(
                rows.map((row) => row.node),
                lifetime,
              );
              for (const row of rows) classify(row, await document.source.readDescriptor(row.node, lifetime));
            }
          } catch (error) {
            task.abort(error);
            throw error;
          }
        }),
      );
      await Promise.all(jobs);
      signal.throwIfAborted();
      return ordinary;
    } finally {
      task.abort();
      await Promise.allSettled(jobs);
    }
  }
  readingUnitBatches<Row extends LogicalLayoutRecord>(rows: readonly Row[]): Row[][] {
    return (
      (this.manifest.layout && this.directory?.readingUnitBatches(this.manifest.layout.digest, rows)) ||
      rows.map((row) => [row])
    );
  }
  /** The ordered delivery already contains the native mount tree, controls
   * and physical closure. Only selected units join this preparation. */
  async prepareReadingUnits(
    input: Iterable<LogicalLayoutRecord>,
    signal: AbortSignal,
    paths: LogicalDocumentPaths,
  ): Promise<{
    ranges: LogicalDocumentInterval[];
    shells: { key: string; from: number; to: number }[];
    nodes: ReadonlyMap<string, LogicalDocumentNode | LogicalReadingShell>;
    positions: ReadonlyMap<string, LogicalDocumentInterval>;
    containers: ReadonlySet<string>;
  } | null> {
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const rows = new Map<string, LogicalLayoutRecord & { ordinal?: number }>(
      [...input].map((row) => [row.key, row]),
    );
    if (this.layout)
      await Promise.all(
        [...rows.values()].map(async (row) => {
          if (row.ordinal !== undefined) return;
          const placed = await this.layout!.locate(row.from, signal);
          if (placed.value.key !== row.key) throw Error("阅读片段不属于指定排版位置");
          rows.set(row.key, { ...row, ordinal: placed.ordinal });
        }),
      );
    const groups =
      this.manifest.layout &&
      (await this.directory?.readingUnits(this.manifest.layout.digest, rows.values(), signal, {
        flows: async (keys, signal) => {
          if (!this.flowPositions) throw Error("阅读文档缺少正文放置");
          const requested = [...keys],
            placed = await this.flowPositions.getMany(
              requested.map((key) => logicalNodeAddress("node", key)),
              signal,
            );
          return new Map(
            requested.flatMap((key) => {
              const from = placed.get(logicalNodeAddress("node", key));
              return from === undefined ? [] : [[key, from] as const];
            }),
          );
        },
        shards: async (keys, signal) => {
          if (!this.shardPositions) throw Error("阅读文档缺少分片放置");
          const requested = [...keys],
            placed = await this.shardPositions.getMany(
              requested.map((key) => logicalNodeAddress("node", key)),
              signal,
            );
          return new Map(
            requested.flatMap((key) => {
              const ordinal = placed.get(logicalNodeAddress("node", key));
              return ordinal === undefined ? [] : [[key, ordinal] as const];
            }),
          );
        },
      }));
    if (!groups?.length) return null;
    if (groups.length !== rows.size) throw Error("编译阅读目录缺少当前片段");
    const plan: CompiledReadingPreparation = prepared.compiled ?? {
      entries: new Map(),
      ranges: [],
      shells: [],
    };
    const requests = new Map<string, (typeof groups)[number]["requests"][number]>();
    for (const group of groups) {
      const row = rows.get(group.key)!,
        reading = group.reading!;
      if (reading.version !== 1 || reading.extent !== row.to - row.from)
        throw Error("编译阅读片段与当前排版范围不一致");
      const owner = reading.nodes.find((entry) => entry.node.key === row.key);
      if (!owner || owner.offset !== 0 || owner.node.span?.count !== reading.extent)
        throw Error("编译阅读片段缺少完整正文根");
      for (const request of group.requests) requests.set(request.digest, request);
      const unit: CompiledReadingPreparation["entries"] = new Map();
      for (const entry of reading.nodes) {
        const from = row.from + entry.offset,
          to = from + entry.node.span!.count,
          prior = plan.entries.get(entry.node.key);
        if (prior && (prior.from !== from || prior.to !== to))
          throw Error("相邻阅读片段的共享外壳位置不一致");
        // A content demand upgrades an ancestor shell, never the reverse.
        if (!prior || (prior.shell && !entry.shell)) plan.entries.set(entry.node.key, { ...entry, from, to });
        unit.set(entry.node.key, { ...entry, from, to });
        // A presentation shell carries the selected native tree, not an
        // authoritative children directory. Full-node consumers keep using
        // the source; only completed content joins their prepared cache.
        if (!entry.shell && entry.node.kind === "logical-node")
          prepared.nodes.set(entry.node.key, entry.node);
        prepared.positions.set(entry.node.key, { from, to });
      }
      prepared.readingUnits.set(row.key, unit);
      plan.ranges.push(
        ...reading.ranges.map(({ from, to }) => ({ from: row.from + from, to: row.from + to })),
      );
      plan.shells.push(
        ...reading.shells.map(({ key, from, to }) => ({ key, from: row.from + from, to: row.from + to })),
      );
    }
    await prepareShardContents(requests.values(), signal, this.directory, "parallel");
    signal.throwIfAborted();
    plan.ranges = mergeLogicalDocumentIntervals(plan.ranges);
    plan.shells = [...new Map(plan.shells.map((shell) => [shell.key, shell])).values()];
    prepared.compiled = plan;
    return {
      ranges: plan.ranges,
      shells: plan.shells,
      nodes: new Map([...plan.entries].map(([key, entry]) => [key, entry.node])),
      positions: prepared.positions,
      containers: new Set(
        [...plan.entries.values()].filter(compiledReadingContainer).map((entry) => entry.node.key),
      ),
    };
  }
  /** The current reading rows name completed local contributions. Their exact
   * root descriptors may join the real ancestor walk; no omitted body mounts. */
  async prepareMountGroups(
    rows: Iterable<LogicalLayoutRecord>,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
    trace = false,
  ): Promise<void> {
    signal.throwIfAborted();
    const started = trace ? performance.now() : 0,
      timing = { groupsMs: 0, bytesSummedMs: 0, documentsSummedMs: 0, placementMs: 0 };
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    const selected = new Map([...rows].map((row) => [row.key, row])),
      groups = await this.directory?.mountGroups(selected.keys(), signal, !!prepared, {
        rows: this.manifest.layout
          ? { layoutRoot: this.manifest.layout.digest, values: selected.values() }
          : undefined,
      });
    if (!groups) return;
    if (trace) timing.groupsMs = performance.now() - started;
    const documents = new Map<string, PreparedLocalDocument>(),
      documentRows = new Map<
        PreparedLocalDocument,
        { group: (typeof groups)[number]; row: LogicalLayoutRecord }[]
      >(),
      task = new AbortController(),
      requested = groups.values();
    signal = AbortSignal.any([signal, task.signal]);
    const jobs = Array.from({ length: Math.min(4, groups.length) }, async () => {
      for (const group of requested) {
        const bytesStarted = trace ? performance.now() : 0;
        await prepareShardContents(group.requests, signal, this.directory, "parallel", group.wholePacks);
        if (trace) timing.bytesSummedMs += performance.now() - bytesStarted;
        if (prepared && group.textLayout && !group.document) {
          const { root, record, from, extent } = group.textLayout,
            row = selected.get(group.key)!;
          if (
            root !== this.manifest.textLayout?.digest ||
            record.key !== row.key ||
            record.node !== row.node ||
            (from !== undefined && from !== row.from) ||
            extent !== row.to - row.from
          )
            throw Error("读取组与当前原生排版不一致");
          prepared.textLayouts.set(row.key, { ...record, from: row.from, to: row.to });
        }
        if (!prepared || !group.document) continue;
        const documentStarted = trace ? performance.now() : 0;
        const row = selected.get(group.key)!,
          document = await this.localReadDocument(group.document, group.root, signal, prepared);
        let pending = documentRows.get(document);
        if (!pending) documentRows.set(document, (pending = []));
        pending.push({ group, row });
        documents.set(group.document, document);
        if (trace) timing.documentsSummedMs += performance.now() - documentStarted;
      }
    });
    try {
      await Promise.all(jobs);
      if (prepared) {
        const requestedDocuments = documentRows.entries();
        // One selected Context can supply many rows. Prepare their body
        // directory and local anchors together, then decode within four docs.
        jobs.push(
          ...Array.from({ length: Math.min(4, documentRows.size) }, async () => {
            for (const [document, rows] of requestedDocuments) {
              const documentStarted = trace ? performance.now() : 0,
                count = document.root.span!.count,
                owners: LogicalDocumentNode[] = [];
              await document.source.prepareDescriptors(
                rows.map(({ row }) => row.node),
                signal,
              );
              for (const { row } of rows) owners.push(await document.source.read(row.node, signal));
              const positions = await document.source.positionMany(
                owners.filter((_, index) => rows[index].row.node !== document.source.manifest.root),
                signal,
              );
              let positionIndex = 0;
              for (let index = 0; index < rows.length; index++) {
                const { group, row } = rows[index],
                  owner = owners[index],
                  position =
                    row.node === document.source.manifest.root
                      ? { from: 0, to: count }
                      : positions[positionIndex++],
                  from = row.from - position.from;
                if (
                  owner.key !== row.key ||
                  owner.span?.count !== row.to - row.from ||
                  position.from < 0 ||
                  position.to > count ||
                  from < 0 ||
                  from + count > this.manifest.flow!.count ||
                  (document.from !== undefined && document.from !== from)
                )
                  throw Error("挂载组与当前排版范围不一致");
                document.from = from;
                if (group.textLayout) {
                  const { root, record, from: localFrom, extent } = group.textLayout;
                  if (
                    root !== document.source.manifest.textLayout?.digest ||
                    record.key !== row.key ||
                    record.node !== row.node ||
                    localFrom === undefined ||
                    localFrom !== position.from ||
                    localFrom + extent !== position.to ||
                    extent !== row.to - row.from
                  )
                    throw Error("读取组与当前局部原生排版不一致");
                  // The local scope and its exact row position have now been
                  // authenticated. Native DOM consumes that completed recipe
                  // in the page's coordinates without resolving its scope again.
                  prepared.textLayouts.set(row.key, { ...record, from: row.from, to: row.to });
                }
                if (group.scopePlacement) {
                  const { root, ordinal } = group.scopePlacement,
                    content = document.source.manifest.content;
                  if (
                    root !== this.manifest.content?.digest ||
                    !content ||
                    content.count !== document.source.manifest.shards ||
                    ordinal > this.manifest.shards - content.count ||
                    (document.shardOffset !== undefined && document.shardOffset !== ordinal)
                  )
                    throw Error("来源局部目录与当前分片放置不一致");
                  document.shardOffset = ordinal;
                }
                if (group.placement) {
                  const { root, content, ordinal } = group.placement;
                  if (
                    root !== this.manifest.content?.digest ||
                    canonical(content) !== canonical(document.source.manifest.content) ||
                    ordinal > this.manifest.shards - document.source.manifest.shards ||
                    (document.shardOffset !== undefined && document.shardOffset !== ordinal)
                  )
                    throw Error("挂载组与当前分片放置不一致");
                  document.shardOffset = ordinal;
                }
                prepared.roots.set(document.root.key, {
                  node: document.rootNode,
                  scope: { source: document.source, owner: document.root.key, from, localFrom: 0, count },
                  bytes: document.bytes,
                });
              }
              if (trace) timing.documentsSummedMs += performance.now() - documentStarted;
            }
          }),
        );
        await Promise.all(jobs);
        const placementStarted = trace ? performance.now() : 0;
        const selectedDocuments = [...documents.values()].filter(
            (document) => document.source.manifest.content?.count,
          ),
          unresolved = selectedDocuments.filter((document) => document.shardOffset === undefined);
        if (unresolved.length && this.shardPositions && "placeRoots" in this.shardPositions) {
          const ordinals = await this.shardPositions.placeRoots(
            unresolved.map((document) => document.source.manifest.content!),
            signal,
            [...selected.values()].some((row) => row.from === 0) ? 0 : undefined,
          );
          for (const document of unresolved)
            document.shardOffset = ordinals.get(document.source.manifest.content!.digest)!;
        }
        for (const document of selectedDocuments) {
          const offset = document.shardOffset;
          if (offset === undefined) continue;
          const root = prepared.roots.get(document.root.key)!;
          // The authenticated group or global range places the complete local
          // content root, not just its first shard. Local 0..N stays contiguous.
          root.scope.shardOffset = offset;
          if (document.rootOrdinal !== undefined) {
            const ordinal = offset + document.rootOrdinal;
            prepared.shards.set(document.root.key, { node: document.rootNode, ordinal });
            root.node = canonical({ ...document.root, shard: ordinal })!;
          }
        }
        if (trace) timing.placementMs = performance.now() - placementStarted;
      }
    } catch (error) {
      task.abort(error);
      await Promise.allSettled(jobs);
      throw error;
    } finally {
      task.abort();
      if (trace)
        console.debug(
          "[reader timing] mount-groups",
          JSON.stringify({
            totalMs: performance.now() - started,
            rows: selected.size,
            groups: groups.length,
            documents: documents.size,
            ...timing,
          }),
        );
    }
  }
  /** A requested sibling batch already knows its immutable node references.
   * Resolve their body locations together, then share physical reads before
   * ordinary read() validates and places each descriptor. */
  async prepareDescriptors(
    references: Iterable<string | LogicalDocumentNode>,
    signal: AbortSignal,
    scope?: LogicalDocumentReadScope,
  ) {
    signal.throwIfAborted();
    const wanted = [...new Set(references)].filter(
      (reference): reference is string =>
        typeof reference === "string" && !logicalDirectoryCache.getValue(reference),
    );
    if (!wanted.length) return;
    const bodies = scope?.source.bodies ?? this.bodies,
      root = scope?.source.manifest.root ?? this.manifest.root,
      locations = bodies
        ? await bodies.getMany(
            wanted.filter((reference) => reference !== root),
            signal,
          )
        : null,
      hashes = new Set<string>();
    for (const reference of wanted) {
      const body =
        reference === root ? reference : (locations?.get(reference) ?? (bodies ? null : reference));
      if (body) hashes.add(typeof body === "string" ? body : body[0]);
    }
    await prepareShardContents(
      [...hashes].map((digest) => ({ url: this.url(logicalAddressFile(digest)), digest })),
      signal,
      this.directory,
      "parallel",
    );
  }
  async prepareAttributePages(nodes: Iterable<LogicalDocumentNode>, signal: AbortSignal) {
    const requests = new Map<string, { url: string; digest: string }>();
    for (const node of nodes) {
      const reference = node.attributes;
      if (reference && !reference.inline)
        requests.set(reference.digest, { url: this.url(reference.file), digest: reference.digest });
    }
    await prepareShardContents(requests.values(), signal, this.directory, "parallel");
  }
  range<T>(reference: LogicalRangeRef, wholePacks = false): LogicalRange<T> {
    return new LogicalRange<T>(reference, this.base, undefined, this.directory, undefined, wholePacks);
  }
  rangePositions(reference: RangePositionsV1): LogicalRangePositions {
    return new LogicalRangePositions(reference, this.base, this.directory);
  }
  /** The shard directory is ordered independently of mounted placeholders. */
  async shard(
    ordinal: number,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ): Promise<LogicalDocumentNode> {
    if (!this.manifest.content) throw Error("当前文档没有分页正文目录");
    const row = await this.range<Child>(this.manifest.content).get(ordinal, signal),
      node = await this.read(row.node, signal, undefined, paths);
    if (node.key !== row.key || node.type !== "shard" || node.shard !== ordinal)
      throw Error("逻辑正文分片顺序不一致");
    return node;
  }
  async *children(
    node: LogicalDocumentNode,
    from: number,
    to: number,
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
  ) {
    let batch: Child[] = [];
    const scope = this.readScopeFor(node.key, paths);
    const read = async (rows: Child[]) => {
      await this.prepareDescriptors(
        rows.map((row) => row.node),
        signal,
        scope,
      );
      const tasks = await Promise.allSettled(rows.map((row) => this.read(row.node, signal, scope, paths))),
        children = tasks.map((task, index) => {
          if (task.status === "rejected") throw task.reason;
          const child = task.value;
          if (child.key !== rows[index].key || child.parent !== node.key) throw Error("逻辑子节点关系不一致");
          return child;
        });
      await this.prepareAttributePages(children, signal);
      return children;
    };
    for await (const row of this.range<Child>(node.children).range(from, to, signal)) {
      batch.push(row.value);
      if (batch.length === 4) {
        yield* await read(batch);
        batch = [];
      }
    }
    if (batch.length) yield* await read(batch);
  }
  async *rows<T>(
    reference: LogicalRangeRef,
    signal: AbortSignal,
    options: { prefetch?: 4 } = {},
  ): AsyncGenerator<T> {
    for await (const row of this.range<T>(reference).range(0, reference.count, signal, options))
      yield row.value;
  }
  text(reference: LogicalRangeRef, signal: AbortSignal): AsyncGenerator<string> {
    return logicalText(this.range<string>(reference), 0, reference.extent, signal);
  }
  /** Native units and terminal DOM nodes share one ordered range. A page of
   * records is enough to move in either direction, even without mounted DOM. */
  async *flow(from: number, to: number, signal: AbortSignal) {
    if (!this.manifest.flow) throw Error("当前文档没有连续范围目录");
    for await (const row of this.range<Child>(this.manifest.flow).range(from, to, signal)) {
      const node = await this.read(row.value.node, signal);
      if (node.key !== row.value.key || node.span?.count !== 1) throw Error("逻辑正文顺序不一致");
      yield { node, ordinal: row.ordinal };
    }
  }
  /** Child extents count native flow records, not DOM descendants. Locate the
   * first and last paths; a huge section never enumerates preceding siblings. */
  async *childrenInRange(
    node: LogicalDocumentNode,
    from: number,
    to: number,
    signal: AbortSignal,
    observe?: LogicalWindowPreparation["observe"],
    wholePacks = false,
    paths?: LogicalDocumentPaths,
  ): AsyncGenerator<LogicalDocumentSlice> {
    if (!node.span || !this.manifest.flow) throw Error("当前逻辑节点没有连续范围");
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    if (node.type === "unit" || !node.children.count || from === to) return;
    const start = Math.max(from, 0),
      end = Math.min(to, node.span.count);
    if (start >= end) return;
    if (node.children.extent !== node.span.count) throw Error("逻辑正文子范围聚合不一致");
    const children = this.range<Child>(node.children, wholePacks);
    const scope = this.readScopeFor(node.key, paths),
      parentPosition =
        prepared?.positions.get(node.key) ??
        this.readingPaths?.positions.get(node.key) ??
        logicalDirectoryCache.getValue<LogicalDocumentInterval>(
          `logical-position:${this.manifest.root}:${node.key}`,
        );
    type Row = { value: Child; extent: number; start: number };
    let batch: Row[] = [];
    const decode = async (row: Row, readSignal: AbortSignal): Promise<LogicalDocumentSlice> => {
      const child = await this.read(row.value.node, readSignal, scope, paths, observe);
      if (child.key !== row.value.key || child.parent !== node.key || child.span?.count !== row.extent)
        throw Error("逻辑正文子范围关系不一致");
      if (parentPosition) this.retainPosition(child, parentPosition.from + row.start);
      return {
        node: child,
        from: Math.max(0, start - row.start),
        to: Math.min(row.extent, end - row.start),
        start: row.start,
      };
    };
    const read = async (rows: Row[]): Promise<LogicalDocumentSlice[]> => {
      const started = observe ? performance.now() : 0;
      if (rows.length > 1) {
        const prefetchStarted = observe ? performance.now() : 0;
        await this.prepareDescriptors(
          rows.map((row) => row.value.node),
          signal,
          scope,
        );
        observe?.("descriptor-prefetch", performance.now() - prefetchStarted);
      }
      // A single requested branch has no sibling task to cancel. Keep its
      // owning signal instead of adding a controller at every ancestor.
      if (rows.length === 1) {
        try {
          return [await decode(rows[0], signal)];
        } finally {
          observe?.("descriptors", performance.now() - started);
        }
      }
      const task = new AbortController(),
        abort = () => task.abort(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      try {
        const results = await Promise.allSettled(
          rows.map(async (row) => {
            try {
              return await decode(row, task.signal);
            } catch (error) {
              task.abort(error);
              throw error;
            }
          }),
        );
        signal.throwIfAborted();
        const children = results.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
        const attributesStarted = observe ? performance.now() : 0;
        await this.prepareAttributePages(
          children.map(({ node }) => node),
          task.signal,
        );
        observe?.("descriptor-attributes", performance.now() - attributesStarted);
        return children;
      } finally {
        observe?.("descriptors", performance.now() - started);
        task.abort();
        signal.removeEventListener("abort", abort);
      }
    };
    // Decode only four requested child descriptors at once. Their native
    // attachment order and authenticated parent/extent checks stay the same;
    // unrelated branches are never prefetched into a document-wide table.
    for await (const row of children.byExtent(start, end, signal, false, observe)) {
      batch.push(row);
      if (batch.length === 4) {
        yield* await read(batch);
        batch = [];
      }
    }
    if (batch.length) yield* await read(batch);
  }
  /** A batch keeps its own traversal while borrowing only certified products
   * from the same preparation, never the previous window's visited paths. */
  createReadPaths(
    options: { wholeDirectoryPacks?: boolean; seed?: LogicalDocumentPaths } = {},
  ): LogicalDocumentPaths {
    const seed = options.seed && preparationPaths.get(options.seed);
    if (options.seed && (!seed || options.seed.root !== this.manifest.root))
      throw Error("逻辑准备路径不属于当前文档");
    const paths = Object.freeze({ root: this.manifest.root });
    preparationPaths.set(paths, {
      wholeDirectoryPacks: options.wholeDirectoryPacks === true,
      scopes: new Map(seed?.scopes),
      children: new Map(),
      nodes: new Map(),
      positions: new Map(),
      documents: seed?.documents ?? new Map(),
      pendingDocuments: seed?.pendingDocuments ?? new SharedReads(),
      roots: new Map(
        [...(seed?.roots ?? [])].map(([key, value]) => [key, { ...value, scope: { ...value.scope } }]),
      ),
      shards: new Map(seed?.shards),
      textLayouts: new Map(seed?.textLayouts),
      readingUnits: new Map(),
    });
    return paths;
  }
  /** The selected physical group binds an existing native recipe to this
   * document's text directory and the exact current layout row. */
  preparedTextLayout(key: string, paths?: LogicalDocumentPaths): LogicalLayoutRecord | undefined {
    if (!paths) return;
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    let record = prepared.textLayouts.get(key);
    if (!record) {
      // The active window already authenticated these immutable coordinates
      // and recipes against this document. Transfer only the entries actually
      // consumed by its successor, rather than copying all visited paths or
      // resolving an unchanged ancestor's layout through the global directory.
      record = this.readingPaths?.textLayouts.get(key);
      if (record) prepared.textLayouts.set(key, record);
    }
    return record;
  }
  /** Local installation retains units from earlier frontiers. Their native
   * control descriptions have the same lifetime as those mounted units;
   * retiring a unit releases its descriptions too. */
  retainReadPaths(paths: LogicalDocumentPaths, mounted: Iterable<string>): () => void {
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const readingUnits: PreparedDocumentPaths["readingUnits"] = new Map(),
      entries: CompiledReadingPreparation["entries"] = new Map(),
      nodes = new Map(prepared.nodes),
      positions = new Map(prepared.positions);
    for (const key of mounted) {
      const unit = prepared.readingUnits.get(key) ?? this.readingPaths?.readingUnits.get(key);
      if (!unit) continue;
      readingUnits.set(key, unit);
      for (const [key, entry] of unit) {
        const prior = entries.get(key);
        if (!prior || (prior.shell && !entry.shell)) entries.set(key, entry);
        if (!entry.shell && entry.node.kind === "logical-node") nodes.set(key, entry.node);
        positions.set(key, { from: entry.from, to: entry.to });
      }
    }
    const retained = {
      ...prepared,
      readingUnits,
      nodes,
      positions,
      compiled: prepared.compiled && { ...prepared.compiled, entries },
    };
    this.readingPaths = retained;
    return () => {
      if (this.readingPaths === retained) this.readingPaths = undefined;
    };
  }
  /** A real mounted owner already belongs to this document's certified
   * reading product. Its current placement does not need another alias and
   * ancestry lookup. Sparse containers stay out of the complete-node cache. */
  committedReadingLocation(key: string, paths: LogicalDocumentPaths): LogicalDocumentPosition | null {
    const prepared = preparationPaths.get(paths);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const entries = this.readingPaths?.compiled?.entries,
      target = entries?.get(key);
    if (!target || target.shell || target.node.kind !== "logical-node") return null;
    let flow = target;
    while (!flow.node.span) {
      const parent = flow.node.parent && entries!.get(flow.node.parent);
      if (!parent || parent.shell || parent.node.kind !== "logical-node") return null;
      flow = parent;
    }
    if (flow.node.kind !== "logical-node") return null;
    prepared.positions.set(flow.node.key, { from: flow.from, to: flow.to });
    if (!target.shell) prepared.nodes.set(target.node.key, target.node);
    if (!flow.shell) prepared.nodes.set(flow.node.key, flow.node);
    return { target: target.node, flow: flow.node, from: flow.from, to: flow.to };
  }
  /** Native controls can belong to a retained recipe without being a layout
   * row themselves. Their placement is useful without treating a projected
   * shell as an authoritative node or opening its omitted descendants. */
  committedReadingPlacement(key: string) {
    const entry = this.readingPaths?.compiled?.entries.get(key);
    return entry ? { key, from: entry.from, to: entry.to, complete: !entry.shell } : null;
  }
  /** A mounted disclosure already has certified authored attributes and page
   * placement in its reading product. Use that control description directly;
   * a sparse shell still must not enter the authoritative child-node cache. */
  committedDisclosure(address: { key?: string; id?: string }) {
    const entries = this.readingPaths?.compiled?.entries,
      entry = address.key
        ? entries?.get(address.key)
        : [...(entries?.values() ?? [])].find((entry) =>
            entry.attributes?.some((attribute) => attribute.name === "id" && attribute.value === address.id),
          );
    if (!entry || entry.node.type !== "element" || !entry.attributes) return null;
    let from = entry.from;
    if (entry.node.tag === "details") {
      const summary = [...entries!.values()].find(
        (child) => child.node.parent === entry.node.key && child.node.tag === "summary",
      );
      // A recipe can own the summary internally. Its normal range reader
      // remains responsible when no separate summary placement was delivered.
      if (!summary) return null;
      from = summary.to;
    }
    return { node: entry.node, attributes: entry.attributes, range: { from, to: entry.to } };
  }
  /** Only complete payload leaves requested by this preparation may enter its
   * resource pipeline. Ancestors and omitted siblings do not. */
  async *preparedPayloads(paths: LogicalDocumentPaths, signal: AbortSignal) {
    const prepared = preparationPaths.get(paths),
      budget = createReaderTaskBudget(signal);
    if (!prepared || paths.root !== this.manifest.root) throw Error("逻辑准备路径不属于当前文档");
    const root = await this.read(this.manifest.root, signal),
      first = prepared.children.get(root.key),
      stack = first ? [{ path: first, at: 0 }] : [];
    // Receipt insertion order follows model traversal and can be reversed.
    // Walk the requested tree in reading order, so later units cannot occupy
    // every slot while the first visible unit is still waiting for its body.
    while (stack.length) {
      const pending = budget();
      if (pending) await pending;
      const frame = stack.at(-1)!;
      if (frame.at === frame.path.children.length) {
        stack.pop();
        continue;
      }
      const child = frame.path.children[frame.at++],
        node = child.node;
      if (
        node.delivery &&
        (node.type === "slice" || (node.type === "shard" && !node.children.count)) &&
        coversRanges(frame.path.requested ?? frame.path.ranges, [
          { from: child.start, to: child.start + node.span!.count },
        ])
      )
        yield node;
      else {
        const path = prepared.children.get(node.key);
        if (path) stack.push({ path, at: 0 });
      }
    }
  }
  /** Disjoint control/content ranges share one ancestor path and one native
   * element. No duplicate article or retained tree of omitted siblings. */
  async *childrenInRanges(
    node: LogicalDocumentNode,
    ranges: LogicalDocumentInterval[],
    signal: AbortSignal,
    paths?: LogicalDocumentPaths,
    observe?: LogicalWindowPreparation["observe"],
  ): AsyncGenerator<LogicalDocumentSelection> {
    signal.throwIfAborted();
    const prepared = paths && preparationPaths.get(paths);
    if (paths && (!prepared || paths.root !== this.manifest.root)) throw Error("逻辑准备路径不属于当前文档");
    const requested = prepared ? mergeLogicalDocumentIntervals(ranges) : ranges,
      known = prepared && (prepared.children.get(node.key) ?? this.readingPaths?.children.get(node.key)),
      from = node.parent === null ? 0 : prepared?.positions.get(node.key)?.from,
      local = prepared?.roots.get(node.key);
    // A layout row proves the local offset, but only the actual ancestor path
    // proves this placement of the complete root. Match the whole descriptor,
    // including its parent, fields and child ranges, before borrowing bodies.
    if (local) {
      if (from !== local.scope.from) observe?.("scope-position-miss", 0);
      else if (canonical(node) !== local.node) observe?.("scope-descriptor-miss", 0);
      else {
        const address = this.readScopeKey(node.key);
        logicalDirectoryCache.putValue(address, local.scope, address.length * 2 + local.bytes + 512);
        this.bindReadScope(node.key, local.scope, paths);
        observe?.("scope-bound", 0);
      }
    }
    const scope = this.readScopeFor(node.key, paths);
    const remember = (child: { node: LogicalDocumentNode; start: number }) => {
      if (scope) this.bindReadScope(child.node.key, scope, paths);
      if (!prepared || from === undefined) return;
      const start = from + child.start;
      prepared.nodes.set(child.node.key, child.node);
      prepared.positions.set(child.node.key, { from: start, to: start + child.node.span!.count });
      // Both freshly decoded children and cached paths have authenticated
      // parent/span relationships. Reuse that coordinate when a component
      // opens its local directory outside this window's private path receipt.
      this.retainPosition(child.node, start);
    };
    if (prepared && from !== undefined) {
      prepared.nodes.set(node.key, node);
      prepared.positions.set(node.key, { from, to: from + node.span!.count });
    }
    if (
      known &&
      known.digest === node.children.digest &&
      known.count === node.children.count &&
      known.extent === node.children.extent &&
      known.span === node.span?.count &&
      known.type === node.type &&
      coversRanges(known.ranges, requested)
    ) {
      // A newly decoded reference can carry a different inline object even
      // when it advertises the same digest. Verify that supplied root too;
      // the receipt replaces repeated descent, never its authentication.
      if (requested.length && known.children.length)
        await this.range<Child>(node.children, prepared?.wholeDirectoryPacks).page(node.children, signal);
      const children: PreparedChildPath["children"] = [];
      for (const child of known.children) {
        signal.throwIfAborted();
        const ranges: LogicalDocumentInterval[] = [];
        for (const range of requested) {
          const from = Math.max(0, range.from - child.start),
            to = Math.min(child.node.span!.count, range.to - child.start);
          if (from < to) ranges.push({ from, to });
        }
        if (ranges.length) {
          children.push(child);
          remember(child);
          yield { ...child, ranges };
        }
      }
      signal.throwIfAborted();
      prepared!.children.set(node.key, { ...known, ranges: childPathRanges(children), requested, children });
      return;
    }
    const children: PreparedChildPath["children"] = [];
    let pending: LogicalDocumentSelection | null = null;
    for (const range of requested)
      for await (const child of this.childrenInRange(
        node,
        range.from,
        range.to,
        signal,
        observe,
        prepared?.wholeDirectoryPacks,
        paths,
      )) {
        if (pending?.node.key !== child.node.key) {
          if (pending) {
            if (prepared) children.push({ node: pending.node, start: pending.start });
            remember(pending);
            yield pending;
          }
          pending = { node: child.node, ranges: [], start: child.start };
        }
        const previous = pending!.ranges.at(-1);
        if (previous && previous.to === child.from) previous.to = child.to;
        else pending!.ranges.push({ from: child.from, to: child.to });
      }
    if (pending) {
      if (prepared) children.push({ node: pending.node, start: pending.start });
      remember(pending);
      yield pending;
    }
    signal.throwIfAborted();
    if (prepared)
      prepared.children.set(node.key, {
        digest: node.children.digest,
        count: node.children.count,
        extent: node.children.extent,
        span: node.span?.count,
        type: node.type,
        // A verified child descriptor proves its whole extent in this parent,
        // even when only its middle was requested. A slightly wider viewport
        // inside that same child needs no second directory descent; unknown
        // siblings still require their ordinary authenticated range reads.
        ranges: childPathRanges(children),
        requested,
        children,
      });
  }
  async *ancestors(node: LogicalDocumentNode, signal: AbortSignal, paths?: LogicalDocumentPaths) {
    const seen = new Set([node.key]);
    while (node.parent !== null) {
      if (seen.has(node.parent)) throw Error("逻辑文档祖先形成循环");
      seen.add(node.parent);
      node = await this.node(node.parent, signal, paths);
      yield node;
    }
  }
}

export function logicalDocumentFromDocument(page: Document, base: string): LogicalDocument | null {
  const marker = page.getElementById("airi-logical-document");
  return marker
    ? new LogicalDocument(
        JSON.parse(marker.textContent ?? "{}"),
        marker.dataset.compilerBase ?? base,
        payloadDirectoryFromMarker(page.getElementById("airi-payload-directory"), base),
      )
    : null;
}
export function logicalDocumentFromPage(): LogicalDocument | null {
  return logicalDocumentFromDocument(document, document.baseURI);
}
