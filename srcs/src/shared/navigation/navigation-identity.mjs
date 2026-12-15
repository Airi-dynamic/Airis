/** Content identities shared by navigation codecs and feature queries. */
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

export const navigationHash = (value) =>
  bytesToHex(sha256(typeof value === "string" ? new TextEncoder().encode(value) : value));
export function navigationRef(ref) {
  if (
    !ref ||
    !/^[a-f0-9]{64}$/.test(ref.hash) ||
    !/^[a-f0-9]{64}$/.test(ref.data) ||
    !Number.isSafeInteger(ref.bytes) ||
    ref.bytes < 1 ||
    ref.bytes > 262144
  )
    throw Error("Invalid navigation resource identity");
  return ref;
}
