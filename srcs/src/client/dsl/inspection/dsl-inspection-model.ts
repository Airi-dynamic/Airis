import { LogicalRange, logicalText, type LogicalRangeRef } from "../../logical/logical-range";
import { LogicalAddresses, type LogicalAddressIndex } from "../../logical/logical-addresses";
import { payloadDirectoryFromPage } from "../../resources/payload-directory";

export type DslInspectionRecord = {
  key: string;
  sha256: string;
  rawBytes: number;
  type: string;
  lane: number;
  address: string;
  source: string;
  position: { from: number; to: number; line: number; column: number; endLine: number; endColumn: number };
  raw: LogicalRangeRef;
  following: {
    raw: LogicalRangeRef;
    sha256: string | null;
    rawBytes: number;
    dsl: boolean;
    position: unknown;
  } | null;
};
export type DslInspectionIdentity = Pick<DslInspectionRecord, "key" | "type" | "lane" | "source" | "address">;
type DslSourceReturn = {
  source: string;
  digest: string;
  page: string;
  pageDigest: string;
  root: LogicalRangeRef;
  index: LogicalAddressIndex | null;
};
type DslMemberReturn = { key: string; fragment: string | null; kind: "block" | "section" | "page" };
export type DslInspectionManifest = {
  version: 1;
  dataset: string;
  inputs: string;
  inventory: string;
  root: LogicalRangeRef;
  identities?: LogicalRangeRef;
  identitiesVersion?: 2;
  index: LogicalAddressIndex | null;
  counts: Record<string, number>;
  disclosures?: { layout: string; members: string; closed?: true; spans?: number[] };
  groups: { type: string; lane: number; from: number; to: number }[];
  returns?: { root: LogicalRangeRef; index: LogicalAddressIndex | null; base: string };
};
export type DslInspectionScope = { types: string[]; lanes: number[] };
const acceptsGroup = (scope: DslInspectionScope, group: { type: string; lane: number }) =>
  (!scope.types.length || scope.types.includes(group.type)) &&
  (!scope.lanes.length || scope.lanes.includes(group.lane));

export function dslInspectionScopeFromRoute(
  manifest: Pick<DslInspectionManifest, "counts">,
  route: string,
): DslInspectionScope {
  const url = new URL(route),
    type = url.searchParams.get("inspection-type"),
    lane = Number(url.searchParams.get("inspection-lane"));
  return {
    types: type && Object.hasOwn(manifest.counts, type) ? [type] : [],
    lanes: Number.isInteger(lane) && lane >= 1 && lane <= 16 ? [lane - 1] : [],
  };
}

/** Metadata, original text and addresses use the document's authenticated
 * delivery and decoded-page budget. No array of all inspection blocks lives
 * in this model. Group summaries depend only on dialects and 16 stable lanes. */
export class DslInspectionModel {
  readonly rows: LogicalRange<DslInspectionRecord>;
  private index: LogicalAddresses | null;
  private compact: LogicalRange<DslInspectionIdentity> | null;
  private directory = payloadDirectoryFromPage();
  constructor(
    readonly manifest: DslInspectionManifest,
    private base = document.baseURI,
  ) {
    if (manifest.version !== 1) throw Error("检查集合版本不受支持");
    this.rows = new LogicalRange(manifest.root, base, undefined, this.directory);
    this.index = manifest.index ? new LogicalAddresses(manifest.index, base, this.directory) : null;
    this.compact =
      manifest.identities && manifest.identitiesVersion === 2
        ? new LogicalRange(manifest.identities, base, undefined, this.directory)
        : null;
  }
  async get(key: string, signal: AbortSignal): Promise<DslInspectionRecord | null> {
    const ordinal = await this.index?.get(key, signal);
    return ordinal == null ? null : this.rows.get(ordinal, signal);
  }
  async getMany(keys: Iterable<string>, signal: AbortSignal) {
    const positions = await this.index?.getMany(keys, signal),
      result = new Map<string, DslInspectionRecord>();
    for (const [key, ordinal] of positions ?? []) result.set(key, await this.rows.get(ordinal, signal));
    return result;
  }
  async sourceReturn(record: DslInspectionRecord, signal: AbortSignal) {
    const reference = this.manifest.returns;
    if (!reference?.index) return null;
    const sources = new LogicalAddresses(reference.index, this.base, this.directory),
      ordinal = await sources.get(record.source, signal);
    if (ordinal == null) return null;
    const source = await new LogicalRange<DslSourceReturn>(
      reference.root,
      this.base,
      undefined,
      this.directory,
    ).get(ordinal, signal);
    if (source.source !== record.source) throw Error("DSL 返回来源与当前记录不一致");
    const index = source.index && new LogicalAddresses(source.index, this.base, this.directory),
      position = await index?.get(record.key, signal);
    if (position == null) return null;
    const member = await new LogicalRange<DslMemberReturn>(
      source.root,
      this.base,
      undefined,
      this.directory,
    ).get(position, signal);
    if (member.key !== record.key) throw Error("DSL 返回位置与当前记录不一致");
    const url = new URL(source.page, new URL(reference.base, this.base));
    if (member.fragment) url.hash = encodeURIComponent(member.fragment);
    return { url: url.href, kind: member.kind };
  }
  async *records(scope: DslInspectionScope, signal: AbortSignal) {
    const types = new Set(scope.types),
      lanes = new Set(scope.lanes);
    for (const group of this.manifest.groups) {
      if ((types.size && !types.has(group.type)) || (lanes.size && !lanes.has(group.lane))) continue;
      for await (const row of this.rows.range(group.from, group.to, signal)) yield row.value;
    }
  }
  private async *identityRange(from: number, to: number, signal: AbortSignal) {
    if (!this.compact) {
      for await (const {
        value: { key, type, lane, source, address },
      } of this.rows.range(from, to, signal))
        yield { key, type, lane, source, address };
      return;
    }
    for await (const row of this.compact.range(from, to, signal)) yield row.value;
  }
  async *identities(scope: DslInspectionScope, signal: AbortSignal): AsyncGenerator<DslInspectionIdentity> {
    for (const group of this.manifest.groups) {
      if (acceptsGroup(scope, group)) yield* this.identityRange(group.from, group.to, signal);
    }
  }
  /** The fixed type/lane summaries identify changed groups without reading
   * every member. Each yielded identity still needs the reader's certified
   * member-owned ranges before it can change the document. */
  scopeChangeCount(previous: DslInspectionScope, next: DslInspectionScope) {
    return this.manifest.groups.reduce(
      (count, group) =>
        count + (acceptsGroup(previous, group) === acceptsGroup(next, group) ? 0 : group.to - group.from),
      0,
    );
  }
  async *scopeChanges(previous: DslInspectionScope, next: DslInspectionScope, signal: AbortSignal) {
    for (const group of this.manifest.groups) {
      const visible = acceptsGroup(next, group);
      if (visible === acceptsGroup(previous, group)) continue;
      for await (const record of this.identityRange(group.from, group.to, signal)) yield { record, visible };
    }
  }
  async *raw(record: DslInspectionRecord, signal: AbortSignal, includeFollowing = false) {
    const read = (root: LogicalRangeRef) =>
      logicalText(
        new LogicalRange<string>(root, this.base, undefined, this.directory),
        0,
        root.extent,
        signal,
      );
    yield* read(record.raw);
    if (includeFollowing && record.following) {
      yield "\n\n";
      yield* read(record.following.raw);
    }
  }
  /** A trash page identifies its blocks without loading entire raw fields. */
  async preview(record: DslInspectionRecord, signal: AbortSignal) {
    const end = Math.min(record.raw.extent, 320),
      range = new LogicalRange<string>(record.raw, this.base, undefined, this.directory);
    let text = "";
    for await (const chunk of logicalText(range, 0, end, signal)) text += chunk;
    return text.replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + (end < record.raw.extent ? "…" : "");
  }
  async originalBlob(record: DslInspectionRecord, signal: AbortSignal, includeFollowing = false) {
    const parts: BlobPart[] = [];
    for await (const text of this.raw(record, signal, includeFollowing)) parts.push(text);
    // A requested export owns its full output. Normal inspection reads only
    // the current records; this Blob is released by its export consumer.
    return new Blob(parts, { type: "text/plain;charset=utf-8" });
  }
}
