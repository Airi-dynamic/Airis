import { inflateContentText } from "../../resources/content-gzip";
import { loadPayload, loadPayloadGroup, type PayloadReadRequest } from "../../resources/payloads";
import { SharedReads } from "../../resources/shared-read";
import { payloadDirectoryFromPage, type PayloadDirectory } from "../../resources/payload-directory";
import type { ResourceRequest } from "../../resources/resource-provider";

/** Immutable source text is shared by the reader and its inert mirrors. Fetch
 * and inflate during preparation; entering the viewport only parses ready text.
 * The resource provider retains ownership of integrity and request cancellation. */
const decoded = new Map<string, string>();
const pending = new SharedReads<string>();
let retained = 0;
/** A selected authenticated native reading body can close its original field
 * set at publication. Share those completed strings with the same bounded
 * cache used by individual field reads, without a second lifetime or identity. */
export function rememberShardContent(digest: string, text: string): void {
  if (text.length * 2 > 32 * 1024 ** 2) return;
  const old = decoded.get(digest);
  if (old !== undefined) retained -= old.length * 2;
  decoded.delete(digest);
  decoded.set(digest, text);
  retained += text.length * 2;
  while (retained > 32 * 1024 ** 2) {
    const first = decoded.keys().next().value!;
    retained -= decoded.get(first)!.length * 2;
    decoded.delete(first);
  }
}
export function peekShardContent(digest: string): string | null {
  const text = decoded.get(digest);
  if (text === undefined) return null;
  decoded.delete(digest);
  decoded.set(digest, text);
  return text;
}
/** Prepare only the caller's current mount closure. Decoding enters the same
 * SharedReads and byte-budgeted text cache as subsequent individual reads. */
export async function prepareShardContents(
  requests: Iterable<PayloadReadRequest>,
  signal: AbortSignal,
  directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  cache: ResourceRequest["cache"] = "parallel",
  wholePacks = false,
): Promise<void> {
  signal.throwIfAborted();
  const missing = [...requests].filter(({ digest }) => peekShardContent(digest) === null);
  if (!missing.length) return;
  const bytes = await loadPayloadGroup(missing, signal, directory, cache, wholePacks);
  await Promise.all(
    missing.map(({ url, digest }) =>
      sharedShardContent(url, digest, signal, directory, cache, () => bytes.get(digest)!),
    ),
  );
}
export async function readShardContent(
  url: string,
  digest: string,
  signal: AbortSignal,
  directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  cache: ResourceRequest["cache"] = "parallel",
  wholePack = false,
): Promise<string> {
  // Published shard markers carry the exact packed record. Consecutive DOM
  // shards can live far apart in digest-ordered packs. Directory traversals
  // still share nearby windows and explicit whole-pack reads.
  const packRead = wholePack ? "whole" : url.includes("#") ? "record" : "nearby";
  return sharedShardContent(url, digest, signal, directory, cache, (shared) =>
    loadPayload(url, digest, shared, directory, cache, packRead),
  );
}
async function sharedShardContent(
  url: string,
  digest: string,
  signal: AbortSignal,
  directory: PayloadDirectory | null,
  cache: ResourceRequest["cache"],
  load: (signal: AbortSignal) => Uint8Array | Promise<Uint8Array>,
): Promise<string> {
  signal.throwIfAborted();
  const known = peekShardContent(digest);
  if (known !== null) return known;
  return pending.read(JSON.stringify([url, digest, directory?.identity, cache]), signal, async (shared) => {
    const bytes = await load(shared);
    const text = await inflateContentText(bytes, shared);
    shared.throwIfAborted();
    // Oversized legal payloads can still be consumed by their owner. Retaining
    // that one string must not silently exceed the shared decoded cache budget.
    rememberShardContent(digest, text);
    return text;
  });
}
