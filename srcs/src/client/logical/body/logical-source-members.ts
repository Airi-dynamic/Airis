import type { LogicalDocument, LogicalDocumentInterval } from "../logical-document";
import { type LogicalRangeRef, isLogicalRangeRef } from "../logical-range";
import type { LogicalAddressIndex, LogicalAddresses } from "../logical-addresses";
import { logicalSourceMemberAddress } from "../../../shared/logical/logical-document.mjs";
import { LogicalRangePositions, type RangePositionsV1 } from "../logical-range-positions";

export type LogicalSourceMembersReference = {
  version: 1 | 2;
  document: string;
  layout: string;
  root: LogicalRangeRef;
  index?: LogicalAddressIndex | null;
  positions?: RangePositionsV1;
  nodes?: LogicalAddressIndex | null;
  coverage?: LogicalRangeRef;
  coverageLayout?: LogicalRangeRef;
  coverageGeometry?: { base: string; mask: string; root: LogicalRangeRef };
  intersections?: Record<string, [body: LogicalRangeRef, geometry: LogicalRangeRef]>;
  selections?: Record<
    string,
    {
      root: LogicalRangeRef;
      outline: LogicalAddressIndex["root"] | null;
      outlineVisibility?: { rows: string; root: LogicalRangeRef };
      coverageGeometry?: { base: string; mask: string; root: LogicalRangeRef };
    }
  >;
};
export type LogicalSourceMemberOwnership = {
  source: string;
  key: string;
  node: string;
  address: string;
  kind: string;
  ranges: LogicalRangeRef;
  outline: string[];
  nextOnNode?: number;
  nextOnNodeOffset?: number;
};
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** A generation-bound, paged directory. A Context owns its own flow, including
 * its associated source; independently inspected descendants own theirs.
 * Decoding one member never enumerates the book or its other member ranges. */
export class LogicalSourceMembers {
  private rows;
  private accepted = new WeakSet<LogicalSourceMemberOwnership>();
  constructor(
    private source: LogicalDocument,
    readonly reference: LogicalSourceMembersReference,
    private addresses: LogicalAddresses | LogicalRangePositions | null,
    private nodes: LogicalAddresses | LogicalRangePositions | null = null,
  ) {
    if (
      ![1, 2].includes(reference.version) ||
      reference.document !== source.manifest.root ||
      reference.layout !== source.manifest.layout?.digest ||
      !isLogicalRangeRef(reference.root) ||
      (reference.version === 1 && reference.root.count !== (reference.index?.root.count ?? 0)) ||
      (reference.version === 2 && reference.positions?.root.digest !== reference.root.digest)
    )
      throw Error("来源成员拥有目录不属于当前文档排版");
    this.rows = source.range<LogicalSourceMemberOwnership>(reference.root);
    if (reference.version === 2) {
      this.addresses = source.rangePositions(reference.positions!);
      this.nodes = this.addresses;
    }
  }
  get identity(): string {
    return JSON.stringify([
      this.reference.document,
      this.reference.layout,
      this.reference.root.digest,
      this.reference.index?.root.ref ?? null,
      this.reference.nodes?.root.ref ?? null,
      this.reference.positions?.anchors?.root.ref ?? null,
      this.reference.positions?.pages.root.ref ?? null,
      this.reference.coverage?.digest ?? null,
      this.reference.coverageLayout?.digest ?? null,
      this.reference.selections ?? null,
    ]);
  }
  private capture(row: LogicalSourceMemberOwnership, ordinal: number) {
    if (this.reference.version === 2 && row.nextOnNodeOffset !== undefined)
      row = { ...row, nextOnNode: ordinal + row.nextOnNodeOffset };
    if (
      !row ||
      typeof row.source !== "string" ||
      typeof row.key !== "string" ||
      !row.key ||
      !hash(row.node) ||
      row.address !== logicalSourceMemberAddress(row.source, row.key) ||
      !row.kind?.startsWith("code:") ||
      !isLogicalRangeRef(row.ranges) ||
      !Array.isArray(row.outline) ||
      row.outline.some((id) => typeof id !== "string" || !id)
    )
      throw Error("来源成员拥有记录无效");
    Object.freeze(row.outline);
    Object.freeze(row.ranges);
    Object.freeze(row);
    this.accepted.add(row);
    return row;
  }
  async get(source: string, key: string, signal: AbortSignal) {
    return (await this.getMany([{ source, key }], signal))[0];
  }
  /** Resolve the caller's bounded address frontier together. Each returned
   * receipt still authenticates its own source/key and member-owned ranges. */
  async getMany(requested: readonly { source: string; key: string }[], signal: AbortSignal) {
    signal.throwIfAborted();
    const requests = requested.map(({ source, key }) => ({
        source,
        key,
        address: logicalSourceMemberAddress(source, key),
      })),
      positions = await this.addresses?.getMany(
        requests.map((row) => row.address),
        signal,
      );
    signal.throwIfAborted();
    const result = await Promise.all(
      requests.map(async ({ source, key, address }) => {
        const ordinal = positions?.get(address);
        if (ordinal === undefined) return null;
        const row = this.capture(await this.rows.get(ordinal, signal), ordinal);
        if (row.source !== source || row.key !== key) throw Error("来源成员拥有地址与内容不一致");
        return row;
      }),
    );
    signal.throwIfAborted();
    return result;
  }
  async *records(from: number, to: number, signal: AbortSignal) {
    for await (const row of this.rows.range(from, to, signal)) yield this.capture(row.value, row.ordinal);
  }
  /** Resolve only this prepared window's node keys. Multiple source members
   * sharing a root remain a forward chain in the same paged record directory. */
  async *forNodes(keys: Iterable<string>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.nodes) throw Error("当前成员目录没有交付节点反向定位，请重新构建");
    for (const [node, first] of await this.nodes.getMany(keys, signal)) {
      let ordinal: number | undefined = first;
      while (ordinal !== undefined) {
        const member = this.capture(await this.rows.get(ordinal, signal), ordinal);
        if (
          member.node !== node ||
          (member.nextOnNode !== undefined &&
            (!Number.isSafeInteger(member.nextOnNode) ||
              member.nextOnNode <= ordinal ||
              member.nextOnNode >= this.rows.root.count))
        )
          throw Error("成员节点关系与当前目录不一致");
        yield member;
        ordinal = member.nextOnNode;
      }
    }
  }
  async *ranges(member: LogicalSourceMemberOwnership, signal: AbortSignal) {
    if (!this.accepted.has(member)) throw Error("来源成员拥有记录不属于当前目录读取");
    const range = this.source.range<LogicalDocumentInterval>(member.ranges),
      origin =
        this.reference.version === 2
          ? (await this.source.position(await this.source.node(member.node, signal), signal)).from
          : 0;
    let previous = 0;
    for await (const row of range.range(0, range.root.count, signal)) {
      const value = origin ? { from: origin + row.value.from, to: origin + row.value.to } : row.value;
      if (
        !Number.isSafeInteger(value.from) ||
        !Number.isSafeInteger(value.to) ||
        value.from < previous ||
        value.to <= value.from ||
        value.to > (this.source.manifest.flow?.count ?? 0)
      )
        throw Error("来源成员拥有范围无效");
      previous = value.to;
      yield value;
    }
  }
}
