/** Direct authenticated DAG records. Original navigation gzip and identities stay intact. */
export const NAVIGATION_RECORD_PROTOCOL = "airi-navigation-record/1";
export const NAVIGATION_RECORD_TARGET_BYTES = 192 * 1024;
export const NAVIGATION_RECORD_MAX_PACK_BYTES = 1024 * 1024 - 1;
export const NAVIGATION_RECORD_MAX_WIRE_BYTES = 16 + 4 * Math.ceil(NAVIGATION_RECORD_MAX_PACK_BYTES / 3);
const hashPattern = /^[a-f0-9]{64}$/u;
const magic = 0x41524431; // ARD1; little endian numeric fields.
export function navigationRecordLocation(value, { local = false } = {}) {
  if (
    !value ||
    !hashPattern.test(value.hash) ||
    (!local && !hashPattern.test(value.pack)) ||
    (local && value.pack != null && !hashPattern.test(value.pack)) ||
    !Number.isSafeInteger(value.offset) ||
    value.offset < 0 ||
    value.offset % 3 ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 16 ||
    value.offset + value.bytes > NAVIGATION_RECORD_MAX_PACK_BYTES
  )
    throw Error("Invalid navigation record location");
  return { pack: value.pack ?? null, hash: value.hash, offset: value.offset, bytes: value.bytes };
}
const writeHash = (target, at, hash) => {
  for (let i = 0; i < 32; i++) target[at + i] = parseInt(hash.slice(i * 2, i * 2 + 2), 16);
};
const readHash = (raw, at) => {
  let hash = "";
  for (let i = 0; i < 32; i++) hash += raw[at + i].toString(16).padStart(2, "0");
  return hash;
};
export function encodeNavigationRecord(gzip, children) {
  if (!(gzip instanceof Uint8Array) || !gzip.length || !Array.isArray(children))
    throw Error("Invalid navigation record body");
  const links = children.map((child) => navigationRecordLocation(child, { local: true }));
  const length = 16 + gzip.length + links.reduce((sum, child) => sum + (child.pack ? 73 : 41), 0);
  if (length > NAVIGATION_RECORD_MAX_PACK_BYTES) throw Error("Navigation record exceeds pack budget");
  const raw = new Uint8Array(length),
    view = new DataView(raw.buffer);
  view.setUint32(0, magic, true);
  view.setUint32(4, length, true);
  view.setUint32(8, gzip.length, true);
  view.setUint32(12, links.length, true);
  raw.set(gzip, 16);
  let at = 16 + gzip.length;
  for (const child of links) {
    raw[at++] = child.pack ? 1 : 0;
    writeHash(raw, at, child.hash);
    at += 32;
    view.setUint32(at, child.offset, true);
    at += 4;
    view.setUint32(at, child.bytes, true);
    at += 4;
    if (child.pack) {
      writeHash(raw, at, child.pack);
      at += 32;
    }
  }
  return raw;
}
export function decodeNavigationRecord(raw, ownerPack) {
  if (
    !(raw instanceof Uint8Array) ||
    raw.length < 16 ||
    raw.length > NAVIGATION_RECORD_MAX_PACK_BYTES ||
    !hashPattern.test(ownerPack)
  )
    throw Error("Invalid navigation record bytes");
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint32(0, true) !== magic || view.getUint32(4, true) !== raw.length)
    throw Error("Invalid navigation record header");
  const size = view.getUint32(8, true),
    count = view.getUint32(12, true);
  if (!size || 16 + size > raw.length || count > (raw.length - 16 - size) / 41)
    throw Error("Invalid navigation record bounds");
  const gzip = raw.subarray(16, 16 + size),
    children = [];
  let at = 16 + size;
  for (let i = 0; i < count; i++) {
    const remote = raw[at++];
    if (remote > 1 || at + 40 + remote * 32 > raw.length) throw Error("Truncated navigation record link");
    const hash = readHash(raw, at);
    at += 32;
    const offset = view.getUint32(at, true);
    at += 4;
    const bytes = view.getUint32(at, true);
    at += 4;
    const pack = remote ? readHash(raw, at) : ownerPack;
    at += remote * 32;
    // Local references point only backward: no hash cycle or recursive open-pack lookup.
    children.push(navigationRecordLocation({ pack, hash, offset, bytes }));
  }
  if (at !== raw.length) throw Error("Trailing navigation record bytes");
  return { gzip, children };
}
export function navigationRecordRange(input) {
  const location = navigationRecordLocation(input);
  const start = 13 + (location.offset / 3) * 4;
  const length = Math.ceil(location.bytes / 3) * 4;
  return { start, end: start + length - 1, length };
}
