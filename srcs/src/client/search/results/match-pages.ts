import { LOGICAL_ADDRESS_LIMITS } from "../../../shared/logical/logical-addresses.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { IndexTree } from "../../../shared/search/index-tree.mjs";
import type { LogicalRangePage, LogicalRangeRef } from "../../logical/logical-range";
import { validDigestAsync } from "../index/cache";

/** A result and its readers own the pages. Blob handles cross the Worker
 * boundary by structured clone and do not leave query text in reader history.
 * Keep even small payloads addressable: the owner index has only their digest. */
export type MatchPages = Map<string, Blob>;

export class MatchPageStore {
  constructor(readonly pages: MatchPages = new Map()) {}

  private put(raw: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const bytes = portableIndexCodec.utf8(raw),
      digest = portableIndexCodec.digest(bytes);
    if (!this.pages.has(digest)) this.pages.set(digest, new Blob([bytes as BlobPart]));
    return digest;
  }

  private async get(digest: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const page = this.pages.get(digest);
    if (!page) throw Error("搜索结果页缺失");
    const bytes = new Uint8Array(await page.arrayBuffer());
    if (!(await validDigestAsync(bytes, digest))) throw Error("搜索结果页摘要不符");
    signal.throwIfAborted();
    return bytes;
  }

  index(signal: AbortSignal) {
    return new IndexTree(
      {
        get: (digest: string) => this.get(digest, signal),
        put: async (raw: string) => this.put(raw, signal),
      },
      LOGICAL_ADDRESS_LIMITS,
    );
  }

  readonly write = async <T>(page: LogicalRangePage<T>, signal: AbortSignal): Promise<LogicalRangeRef> => {
    const digest = this.put(JSON.stringify(page), signal);
    return { file: "search-result:" + digest, digest, count: page.count, extent: page.extent };
  };

  readonly read = async <T>(ref: LogicalRangeRef, signal: AbortSignal): Promise<LogicalRangePage<T>> => {
    if (ref.file !== "search-result:" + ref.digest) throw Error("搜索结果页地址不一致");
    return JSON.parse(portableIndexCodec.decode(await this.get(ref.digest, signal)));
  };
}

export function matchPageBytes(pages: MatchPages) {
  let bytes = 0;
  for (const [digest, page] of pages) bytes += digest.length * 2 + page.size;
  return bytes;
}
