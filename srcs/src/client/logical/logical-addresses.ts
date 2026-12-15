import { IndexTree } from "../../shared/search/index-tree.mjs";
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import {
  logicalAddressLimitsFor,
  logicalAddressFile,
  logicalAddressIndexValid,
  logicalAddressValueValid,
} from "../../shared/logical/logical-addresses.mjs";
import { readShardContent } from "../reading/windows/shard-content";
import { payloadDirectoryFromPage, type PayloadDirectory } from "../resources/payload-directory";
import { logicalDirectoryCache, type LogicalRangeRef } from "./logical-range";

type AddressKind = "ordinal" | "reference" | "location" | "node" | "range-anchor" | "range-page";

export type LogicalAddressIndex = {
  encoding: string;
  kind?: AddressKind;
  root: { ref: string; layout: string; first: string; last: string; count: number; bytes: number };
};

/** A lookup reads the same persisted radix path as compiler navigation. It
 * neither enumerates author IDs nor requires their elements to exist in DOM. */
type NodeLocation = readonly [reference: string, from: number];
type NodeBodyLocation = readonly [page: string, slot: number, count: number];
export type LogicalRangeAnchor = readonly [page: string, slot: number];
export type LogicalRangePagePosition = {
  reference: LogicalRangeRef;
  parent: string | null;
  slot: number;
  beforeCount: number;
  beforeExtent: number;
  /** Internal ancestry only; the enclosing product's root is placed anew. */
  parents?: readonly (readonly [digest: string, parent: string, count: number, extent: number])[];
};
class LogicalLocations<Value> {
  constructor(
    readonly index: LogicalAddressIndex,
    private base = document.baseURI,
    private kind: AddressKind = "ordinal",
    private directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    if (!logicalAddressIndexValid(index) || (index.kind ?? "ordinal") !== kind)
      throw Error("逻辑地址目录无效");
  }
  async getMany(ids: Iterable<string>, signal: AbortSignal): Promise<Map<string, Value>> {
    signal.throwIfAborted();
    const keys = new Map<string, string>(),
      result = new Map<string, Value>(),
      cacheKey = (digest: string) => `logical-address:${this.index.root.ref}:${this.kind}:${digest}`;
    for (const id of ids) {
      const digest = portableIndexCodec.digest(id),
        known = logicalDirectoryCache.getValue<{ value: Value | null }>(cacheKey(digest));
      if (known) {
        if (known.value !== null) result.set(id, known.value);
      } else keys.set(id, digest);
    }
    if (!keys.size) return result;
    const directory = this.directory?.directIndex(this.index.root.ref, this.base) ? null : this.directory,
      tree = new IndexTree(
        {
          // The physical product may deliver this exact index closure directly,
          // avoiding another directory descent for each metadata page. Older
          // products and unlisted local indexes keep their bounded pack reads.
          get: async (hash: string) =>
            portableIndexCodec.utf8(
              await readShardContent(
                new URL(logicalAddressFile(hash), this.base).href,
                hash,
                signal,
                directory,
                "parallel",
                true,
              ),
            ),
        },
        logicalAddressLimitsFor(this.index.root),
        portableIndexCodec,
        { concurrency: 4 },
      );
    const values = await tree.getMany(this.index.root, keys.values());
    signal.throwIfAborted();
    for (const [id, key] of keys) {
      const value = values.get(key);
      if (value !== undefined) {
        if (!logicalAddressValueValid(this.kind, value)) throw Error("逻辑地址位置无效");
        if (Array.isArray(value)) Object.freeze(value);
        result.set(id, value);
      }
      const address = cacheKey(key);
      logicalDirectoryCache.putValue(
        address,
        { value: value ?? null },
        address.length * 2 + (value === undefined ? 0 : JSON.stringify(value).length * 2) + 24,
      );
    }
    return result;
  }
  async get(id: string, signal: AbortSignal): Promise<Value | null> {
    return (await this.getMany([id], signal)).get(id) ?? null;
  }
}

export class LogicalRangeAnchors extends LogicalLocations<LogicalRangeAnchor> {
  constructor(index: LogicalAddressIndex, base = document.baseURI, directory = payloadDirectoryFromPage()) {
    super(index, base, "range-anchor", directory);
  }
}
export class LogicalRangePages extends LogicalLocations<LogicalRangePagePosition> {
  constructor(index: LogicalAddressIndex, base = document.baseURI, directory = payloadDirectoryFromPage()) {
    super(index, base, "range-page", directory);
  }
}

export class LogicalAddresses extends LogicalLocations<number> {
  constructor(
    index: LogicalAddressIndex,
    base = document.baseURI,
    directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    super(index, base, "ordinal", directory);
  }
}
export class LogicalNodeBodies extends LogicalLocations<string | NodeBodyLocation> {
  constructor(
    index: LogicalAddressIndex,
    base = document.baseURI,
    directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    super(index, base, "node", directory);
  }
}
export class LogicalReferences extends LogicalLocations<string | NodeLocation> {
  constructor(
    index: LogicalAddressIndex,
    base = document.baseURI,
    directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    super(index, base, index.kind === "location" ? "location" : "reference", directory);
  }
  async locate(id: string, signal: AbortSignal): Promise<{ reference: string; from: number | null } | null> {
    const value = (await super.getMany([id], signal)).get(id);
    signal.throwIfAborted();
    if (value === undefined) return null;
    // The caller's active transaction owns this receipt even if another read
    // evicts the shared cache before its node body finishes loading.
    return typeof value === "string"
      ? { reference: value, from: null }
      : { reference: value[0], from: value[1] };
  }
  async locateMany(
    ids: Iterable<string>,
    signal: AbortSignal,
  ): Promise<Map<string, { reference: string; from: number | null }>> {
    const values = await super.getMany(ids, signal);
    return new Map(
      [...values].map(([id, value]) => [
        id,
        typeof value === "string"
          ? { reference: value, from: null }
          : { reference: value[0], from: value[1] },
      ]),
    );
  }
  override async getMany(ids: Iterable<string>, signal: AbortSignal): Promise<Map<string, string>> {
    const values = await super.getMany(ids, signal),
      references = new Map<string, string>();
    for (const [id, value] of values)
      if (typeof value === "string") references.set(id, value);
      else references.set(id, value[0]);
    return references;
  }
  override async get(id: string, signal: AbortSignal): Promise<string | null> {
    return (await this.getMany([id], signal)).get(id) ?? null;
  }
}
