import { resources, type ResourceRequest } from "./resource-provider";
import { MinimapFragmentTransport } from "../minimap/capture/minimap-fragment-transport.mjs";
import { payloadPackReference, PAYLOAD_PACK_MAX_RAW } from "../../shared/wire/payload-pack.mjs";
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import { validDigestAsync } from "../search/index/cache";
import {
  payloadDirectoryAddress,
  payloadDirectoryFromPage,
  type PayloadDirectory,
} from "./payload-directory";

export type PayloadReadRequest = { url: string; digest: string; address?: string };
const nearbyBytes = 12 * 1024;
const packs = new Map<string, MinimapFragmentTransport>();
const clearPacks = () => {
  for (const owner of packs.values()) owner.dispose();
  packs.clear();
};
addEventListener("pagehide", clearPacks);
addEventListener("compiler:patch-committed", clearPacks);
function packOwner(target: URL) {
  const base = new URL("./", target).href;
  let owner = packs.get(base);
  if (!owner) {
    while (packs.size >= 4) {
      const first = packs.keys().next().value!;
      packs.get(first)!.dispose();
      packs.delete(first);
    }
    owner = new MinimapFragmentTransport({
      baseURL: base,
      maxBytes: 16 * 2 ** 20,
      maxPackBytes: PAYLOAD_PACK_MAX_RAW,
    });
    packs.set(base, owner);
  }
  return owner;
}

/** Read one caller-selected mount frontier. Metadata may request its existing
 * bounded packs; ordinary content joins nearby wire windows. Neither mode
 * enumerates unrequested logical records or decodes the rest of a document. */
export async function loadPayloadGroup(
  requests: Iterable<PayloadReadRequest>,
  signal: AbortSignal,
  directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  cache?: ResourceRequest["cache"],
  wholePacks = false,
): Promise<Map<string, Uint8Array>> {
  signal.throwIfAborted();
  const inputs = [...requests],
    addresses = directory
      ? await directory.addresses(
          inputs.filter((input) => input.address === undefined),
          signal,
        )
      : new Map<string, string>(),
    pending = new Map<PayloadReadRequest, Promise<Uint8Array>>();
  // The authenticated mount closure owns its direct addresses until this read
  // finishes, independently of unrelated entries in the shared directory LRU.
  for (const input of inputs) if (input.address !== undefined) addresses.set(input.url, input.address);
  type Member = { input: PayloadReadRequest; offset: number; bytes: number };
  const grouped = new Map<string, { owner: MinimapFragmentTransport; pack: string; members: Member[] }>();
  for (const input of inputs) {
    const packed = payloadPackReference(addresses.get(input.url) ?? input.url);
    if (!packed) continue;
    const owner = packOwner(new URL(packed.file));
    if (owner.cache.get("article:" + input.digest)) continue;
    let group = grouped.get(packed.file);
    if (!group) {
      group = { owner, pack: packed.location.pack, members: [] };
      grouped.set(packed.file, group);
    }
    group.members.push({ input, ...packed.location });
  }
  for (const { owner, pack, members } of grouped.values()) {
    members.sort((left, right) => left.offset - right.offset);
    let selected: Member[] = [],
      end = 0;
    const warm = () => {
      if (!selected.length) return;
      const offset = selected[0].offset,
        reading = owner.read({ pack, offset, bytes: end - offset }, signal, {
          whole: wholePacks,
          windowBytes: nearbyBytes,
        });
      for (const member of selected) pending.set(member.input, reading);
      selected = [];
    };
    for (const member of members) {
      if (selected.length && Math.floor(member.offset / nearbyBytes) > Math.ceil(end / nearbyBytes)) warm();
      if (!selected.length) end = 0;
      selected.push(member);
      end = Math.max(end, member.offset + member.bytes);
    }
    warm();
  }
  return new Map(
    await Promise.all(
      inputs.map(async (input) => {
        await pending.get(input);
        // The warm range has no whole-pack certificate. The ordinary consumer
        // authenticates every member and shares its cancellation/cache owner.
        return [
          input.digest,
          await loadPayload(addresses.get(input.url) ?? input.url, input.digest, signal, null, cache),
        ] as const;
      }),
    ),
  );
}

/** Both channels return identical compressed bytes. The provider owns integrity,
 * in-flight sharing, independent cancellation, timeout and script cleanup. */
export async function loadPayload(
  url: string,
  digest: string,
  signal: AbortSignal,
  directory?: PayloadDirectory | null,
  cache?: ResourceRequest["cache"],
  packRead: "record" | "nearby" | "whole" = "nearby",
): Promise<Uint8Array> {
  if (!url.includes("#"))
    url =
      directory === undefined
        ? await payloadDirectoryAddress(url, digest, signal)
        : directory
          ? await directory.address(url, digest, signal)
          : url;
  const packed = payloadPackReference(url);
  if (!packed) return resources.read({ url, digest, encoding: "payload-script", cache }, signal);
  const target = new URL(packed.file),
    owner = packOwner(target);
  const key = "article:" + digest,
    current = owner;
  let bytes = current.cache.get(key);
  if (!bytes)
    bytes = await current.subscribe(
      key,
      async (shared: AbortSignal) => {
        const raw = await current.read(packed.location, shared, {
          whole: packRead === "whole" || target.pathname.includes("/toc-ranges/"),
          windowBytes: packRead === "record" ? 0 : nearbyBytes,
        });
        shared.throwIfAborted();
        const envelope = new TextEncoder().encode('airiPayload("' + portableIndexCodec.base64(raw) + '")\n');
        if (!(await validDigestAsync(envelope, digest))) {
          // Nearby partial bytes have no whole-pack certificate. A failed
          // record must not keep those bytes around to poison the next retry.
          current.cache.clear();
          throw Error("Article logical payload identity mismatch");
        }
        shared.throwIfAborted();
        current.cache.set(key, raw);
        return raw;
      },
      signal,
    );
  if (!bytes) throw Error("Missing article payload record");
  signal.throwIfAborted();
  return bytes;
}
