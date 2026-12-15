import { readShardContent } from "../reading/windows/shard-content";
import { payloadDirectoryFromPage } from "../resources/payload-directory";
import { placeLogicalReadingNode } from "../search/ui/presentation-mutations.mjs";

export function detailRows(data: HTMLElement, signal: AbortSignal): string | Promise<string> {
  const hash = data.dataset.dslDetailResource;
  if (!hash || data.firstChild) return data.innerHTML;
  if (!/^[a-f0-9]{64}$/u.test(hash)) return Promise.reject(Error("详情资源地址无效"));
  const directory = payloadDirectoryFromPage();
  const url = new URL(`content-shards/${hash}.bin`, directory?.base ?? document.baseURI).href;
  return readShardContent(url, hash, signal, directory);
}

/** Only a selected search result needs the canonical hidden nodes. Opening a
 * disclosure uses a visible copy and can release it with the popover. */
export async function materializeDetailSearch(owner: HTMLElement, signal?: AbortSignal): Promise<void> {
  if (!owner.hasAttribute("data-dsl-detail-resource") || owner.firstChild) return;
  const rows = await detailRows(owner, signal ?? new AbortController().signal);
  signal?.throwIfAborted();
  if (owner.isConnected && !owner.firstChild) {
    const fragment = document.createElement("template");
    fragment.innerHTML = rows;
    placeLogicalReadingNode(owner, fragment.content, null);
  }
}
