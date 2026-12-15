import { MinimapFragmentTransport } from "./minimap-fragment-transport.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import {
  minimapFragmentLocation,
  MINIMAP_FRAGMENT_PACK_MAX_RAW,
} from "../../../shared/minimap/minimap-fragment-pack.mjs";
import { validDigestAsync } from "../../search/index/cache";
import { loadPayload } from "../../resources/payloads";
export type MinimapFragmentReference = {
  digest: string;
  file?: string;
  location?: { pack: string; offset: number; bytes: number };
};
function fragmentResourceURL(file: string): string {
  const marker = document.getElementById("reading-live-layout");
  return new URL(file, marker?.dataset.resourceBase ?? document.baseURI).href;
}
let current: { marker: Element | null; base: string; transport: MinimapFragmentTransport } | undefined;
function transport() {
  const marker = document.getElementById("reading-live-layout"),
    base = fragmentResourceURL("reading-map/");
  if (!current || current.marker !== marker || current.base !== base) {
    current?.transport.dispose();
    current = {
      marker,
      base,
      transport: new MinimapFragmentTransport({
        baseURL: base,
        extension: ".bin",
        maxPackBytes: MINIMAP_FRAGMENT_PACK_MAX_RAW,
      }),
    };
  }
  return current.transport;
}
addEventListener("compiler:patch-committed", () => {
  current?.transport.dispose();
  current = undefined;
});
addEventListener("pagehide", () => {
  current?.transport.dispose();
  current = undefined;
});
export async function loadMinimapFragmentPayload(
  ref: MinimapFragmentReference,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!ref.location) {
    if (!ref.file) throw Error("Missing minimap payload address");
    // Native addresses already name their authenticated physical envelope.
    // Race the HTTP cache with persistent storage without waiting for an
    // unrelated article's payload-directory lookup first.
    return loadPayload(fragmentResourceURL(ref.file), ref.digest, signal, null, "parallel");
  }
  if (ref.file || !/^[a-f0-9]{64}$/.test(ref.digest)) throw Error("Invalid packed minimap payload reference");
  const location = minimapFragmentLocation(ref.location),
    owner = transport();
  const key = "minimap:" + ref.digest;
  let bytes = owner.cache.get(key);
  if (!bytes)
    bytes = await owner.subscribe(
      key,
      async (shared: AbortSignal) => {
        const raw = await owner.read(location, shared);
        shared.throwIfAborted();
        const envelope = new TextEncoder().encode('airiPayload("' + portableIndexCodec.base64(raw) + '")\n');
        if (!(await validDigestAsync(envelope, ref.digest)))
          throw Error("Minimap payload record identity mismatch");
        shared.throwIfAborted();
        owner.cache.set(key, raw);
        return raw;
      },
      signal,
    );
  // A caller may transfer this buffer to its decoder worker.
  if (!bytes) throw Error("Missing minimap fragment payload");
  signal.throwIfAborted();
  return bytes.slice();
}
