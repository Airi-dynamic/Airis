/** Physical addresses do not replace the identity of a logical payload. */
import { minimapFragmentLocation } from "../minimap/minimap-fragment-pack.mjs";
export const PAYLOAD_PACK_FORMAT = "airi-content-payload-ranges/1";
export const PAYLOAD_PACK_MAX_RAW = 196596;
export const PAYLOAD_PACK_TARGET_RAW = 98292;
// Transport lookup amortizes a small directory read across many adjacent
// resource requests. Its page/work budget is independent of corpus size.
export const PAYLOAD_DIRECTORY_LIMITS = Object.freeze({ maxEntries: 256, maxBytes: 65536, inlineBytes: 128 });
export function payloadPackReference(file) {
  const at = file.indexOf("#");
  if (at < 0) return null;
  const match = /^#airi-payload=(\d+),(\d+)$/u.exec(file.slice(at));
  const physical = file.slice(0, at),
    pack = /(?:^|\/)([a-f0-9]{64})\.bin$/u.exec(physical)?.[1];
  if (!match || !pack) throw Error("Invalid packed payload address");
  const location = minimapFragmentLocation({ pack, offset: Number(match[1]), bytes: Number(match[2]) });
  return { file: physical, location };
}
export function payloadPackAddress(file, location) {
  location = minimapFragmentLocation(location);
  if (!file.endsWith("/" + location.pack + ".bin")) throw Error("Packed payload path differs");
  return file + "#airi-payload=" + location.offset + "," + location.bytes;
}
