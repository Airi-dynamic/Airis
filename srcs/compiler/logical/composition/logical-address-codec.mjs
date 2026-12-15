import { gzipSync } from "node:zlib";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";

export const encodeLogicalAddressPayload = (raw) =>
  wrapPayload(gzipSync(Buffer.from(raw), { level: 6, mtime: 0 }));

/** External values use the same authenticated payload address as index pages.
 * Canonical JSON, authored keys and the persisted layout remain unchanged. */
export const logicalAddressCodec = {
  ...nativeIndexCodec,
  digest: (raw) => digest(encodeLogicalAddressPayload(raw)),
};
