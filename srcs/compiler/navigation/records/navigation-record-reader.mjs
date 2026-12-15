/** Local artifact adapter for the same direct-record capability reader as the browser. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { NavigationReader } from "../../../src/shared/navigation/symbol-navigation.mjs";
import { navigationRef } from "../../../src/shared/navigation/navigation-identity.mjs";
import { NavigationRecordLoader } from "../../../src/shared/navigation/navigation-record-loader.mjs";
import {
  decodeNavigationRecord,
  navigationRecordLocation,
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  NAVIGATION_RECORD_MAX_WIRE_BYTES,
} from "../../../src/shared/navigation/navigation-record-codec.mjs";

/** Share immutable authenticated packs across document capability views. */
export function createNavigationRecordPackCache({ budget = 32 * 2 ** 20 } = {}) {
  const packs = new Map();
  let retainedBytes = 0;
  return {
    get(key) {
      const value = packs.get(key);
      if (value) {
        packs.delete(key);
        packs.set(key, value);
      }
      return value;
    },
    put(key, value) {
      if (packs.has(key)) return;
      packs.set(key, value);
      retainedBytes += value.length;
      while (retainedBytes > budget && packs.size) {
        const [oldest, bytes] = packs.entries().next().value;
        packs.delete(oldest);
        retainedBytes -= bytes.length;
      }
    },
    clear() {
      packs.clear();
      retainedBytes = 0;
    },
  };
}
export function createNavigationRecordReader({ base, roots = [], packCache }) {
  const owned = !packCache,
    packs = packCache ?? createNavigationRecordPackCache();
  const directory = path.resolve(base, "../symbol-records");
  const transport = {
    async load(input, inputLocation) {
      const ref = navigationRef(input),
        location = navigationRecordLocation(inputLocation);
      const key = path.join(directory, location.pack + ".js");
      let pack = packs.get(key);
      if (!pack) {
        const bytes = await readFile(key);
        if (bytes.length > NAVIGATION_RECORD_MAX_WIRE_BYTES || digest(bytes) !== location.pack)
          throw Error("emitted navigation record pack identity mismatch");
        pack = unwrapPayload(bytes);
        if (pack.length > NAVIGATION_RECORD_MAX_PACK_BYTES || !wrapPayload(pack).equals(bytes))
          throw Error("emitted navigation record pack encoding mismatch");
        // Another concurrent reader may have authenticated this same pack first.
        packs.put(key, pack);
      }
      if (location.offset + location.bytes > pack.length) throw Error("truncated emitted navigation record");
      const raw = pack.subarray(location.offset, location.offset + location.bytes);
      if (digest(raw) !== location.hash) throw Error("emitted navigation record identity mismatch");
      const value = decodeNavigationRecord(raw, location.pack);
      for (const child of value.children)
        if (child.pack === location.pack && child.offset + child.bytes > location.offset)
          throw Error("emitted navigation local link is not backward");
      if (digest(wrapPayload(value.gzip)) !== ref.hash)
        throw Error("emitted navigation semantic envelope mismatch");
      return value;
    },
    dispose() {
      if (owned) packs.clear();
    },
  };
  const loader = new NavigationRecordLoader({ roots, transport });
  return new NavigationReader(
    async (ref) => {
      const packed = await loader.load(ref);
      if (packed) return packed;
      const bytes = await readFile(path.join(base, ref.hash + ".js"));
      if (digest(bytes) !== ref.hash) throw Error("emitted navigation resource digest mismatch");
      return unwrapPayload(bytes);
    },
    { onDecoded: (value, ref, packed) => loader.afterDecode(value, ref, packed) },
  );
}
