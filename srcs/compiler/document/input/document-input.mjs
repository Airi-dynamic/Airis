import { digest } from "../../storage/content-identity.mjs";
const captures = new WeakMap();
/** Invocation-owned text evidence. A worker/JSON flag cannot certify source
 * bytes; this boundary computes the digest once and later pure stages borrow
 * the exact immutable string and its native certificate. */
export function captureDocumentInput(source, { expectedDigest, onWork } = {}) {
  if (typeof source !== "string") throw TypeError("document input must be text");
  if (!source.isWellFormed()) throw Error("document input contains an unpaired UTF-16 surrogate");
  const hash = digest(source),
    bytes = Buffer.byteLength(source, "utf8");
  if (expectedDigest !== undefined && hash !== expectedDigest)
    throw Error("document input snapshot mismatch");
  const token = Object.freeze({});
  captures.set(token, Object.freeze({ source, digest: hash, bytes }));
  onWork?.({ documentInputDigestsComputed: 1, documentInputDigestBytes: bytes });
  return token;
}
export function readDocumentInput(token, source) {
  const value = token && captures.get(token);
  if (!value || value.source !== source) throw Error("document input evidence does not match source");
  return value;
}
export function documentInput(source, { evidence, expectedDigest, onWork } = {}) {
  if (evidence !== undefined) {
    const value = readDocumentInput(evidence, source);
    if (expectedDigest !== undefined && value.digest !== expectedDigest)
      throw Error("document input snapshot mismatch");
    return evidence;
  }
  return captureDocumentInput(source, { expectedDigest, onWork });
}
