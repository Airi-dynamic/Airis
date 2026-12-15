/** Loose writes remain atomic and authoritative. Maintenance may losslessly
 * pack tiny immutable node records; lookup authenticates each packed page.
 * No packed page, missing/corrupt or otherwise, is evidence for a result blob. */
import path from "node:path";
import { readFile, lstat } from "node:fs/promises";
import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { digest } from "./cache/native-digest.mjs";
import { fileStamp, stableTimestamp } from "./dependencies/file-stamp.mjs";
const expand = promisify(gunzip),
  hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const pages = new Map();
let heldBytes = 0;
const heads = new Map();
// Every validated record has exactly {version:1,key,result}. Keep only the two
// 32-byte digests for ordinary lookup, not parsed JSON plus duplicated strings.
// The current 1.7M-record semantic directory fits in ~105 MiB rather than
// repeatedly decompressing its 4096 pages behind a 32 MiB JSON LRU.
const INDEX_BUDGET = 128 * 2 ** 20;
const statistics = { pageDecodes: 0, indexHits: 0, evictions: 0, headReads: 0, headHits: 0 };

function compactIndex(entries) {
  const rows = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    index = Buffer.allocUnsafe(rows.length * 64);
  for (let at = 0; at < rows.length; at++) {
    index.write(rows[at][0], at * 64, 32, "hex");
    index.write(JSON.parse(rows[at][1]).result, at * 64 + 32, 32, "hex");
  }
  return index;
}
function lookup(index, key) {
  const wanted = Buffer.from(key, "hex");
  let lo = 0,
    hi = index.length / 64;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1,
      order = Buffer.compare(index.subarray(mid * 64, mid * 64 + 32), wanted);
    if (order < 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo === index.length / 64 || !index.subarray(lo * 64, lo * 64 + 32).equals(wanted)) return null;
  return { version: 1, key, result: index.toString("hex", lo * 64 + 32, lo * 64 + 64) };
}
export const validNodeRecord = (value, key) =>
  value?.version === 1 &&
  value.key === key &&
  hash(value.result) &&
  Object.keys(value).sort().join() === "key,result,version";
/** Concurrent publishers own independent hash buckets. Only the filesystem
 * placement changes; compiler node keys and record bytes stay unchanged. */
export function nodeRecordPath(root, key) {
  if (!hash(key)) throw Error("invalid compiler node key");
  return path.join(root, "nodes", key.slice(0, 2), key + ".json");
}
function forget(file) {
  const known = pages.get(file);
  if (known) {
    heldBytes -= known.bytes;
    pages.delete(file);
  }
}
async function loadPackedNodePage(root, prefix, { records = false } = {}) {
  if (!/^[a-f0-9]{3}$/u.test(prefix)) throw Error("invalid packed node prefix");
  // Frozen commands intentionally reach the shared CAS through a cache-root
  // alias. Resolve that root, not individual archive redirects: a symlinked
  // packed page still fails the canonical-file check below.
  root = realpathSync(root);
  const directory = path.join(root, "node-packs");
  const headFile = path.join(directory, prefix + ".json"),
    headInfo = lstatSync(headFile, { bigint: true });
  if (!headInfo.isFile()) throw Error("redirected packed node head");
  const headStamp = fileStamp(headInfo),
    cachedHead = heads.get(headFile);
  let head;
  if (cachedHead?.stamp === headStamp && stableTimestamp(headInfo)) {
    statistics.headHits++;
    head = cachedHead.value;
    heads.delete(headFile);
    heads.set(headFile, cachedHead);
  } else {
    statistics.headReads++;
    head = JSON.parse(readFileSync(headFile, "utf8"));
  }
  if (
    head.abi !== "compiler-node-pack/1" ||
    head.prefix !== prefix ||
    !hash(head.hash) ||
    !Number.isSafeInteger(head.count) ||
    head.count < 1 ||
    head.count > 65536
  )
    throw Error("invalid packed node head");
  if (
    head !== cachedHead?.value &&
    stableTimestamp(headInfo) &&
    fileStamp(lstatSync(headFile, { bigint: true })) === headStamp
  ) {
    heads.set(headFile, { stamp: headStamp, value: head });
    while (heads.size > 8192) heads.delete(heads.keys().next().value);
  }
  const file = path.join(directory, head.hash + ".json.gz"),
    before = lstatSync(file, { bigint: true });
  if (!before.isFile() || realpathSync(file) !== file) throw Error("redirected packed node page");
  const stamp = fileStamp(before),
    known = pages.get(file);
  if (!records && known?.stamp === stamp && known.count === head.count && stableTimestamp(before)) {
    statistics.indexHits++;
    pages.delete(file);
    pages.set(file, known);
    return known.index;
  }
  forget(file);
  const bytes = await expand(await readFile(file), { maxOutputLength: 16 * 2 ** 20 }),
    after = await lstat(file, { bigint: true });
  statistics.pageDecodes++;
  if (fileStamp(after) !== stamp || digest(bytes) !== head.hash)
    throw Error("packed node page checksum changed");
  const value = JSON.parse(bytes);
  if (
    value.abi !== "compiler-node-records/1" ||
    value.prefix !== prefix ||
    !Array.isArray(value.records) ||
    value.records.length !== head.count
  )
    throw Error("invalid packed node records");
  const entries = new Map();
  for (const row of value.records) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !hash(row[0]) ||
      !row[0].startsWith(prefix) ||
      typeof row[1] !== "string" ||
      entries.has(row[0]) ||
      !validNodeRecord(JSON.parse(row[1]), row[0])
    )
      throw Error("invalid packed node record");
    entries.set(row[0], row[1]);
  }
  const index = compactIndex(entries);
  if (stableTimestamp(after)) {
    // Concurrent readers may have admitted this page while decompression was
    // pending. Replace its accounting rather than charging the page twice.
    forget(file);
    pages.set(file, { stamp, index, count: head.count, bytes: index.length });
    heldBytes += index.length;
    while (pages.size > 8192 || heldBytes > INDEX_BUDGET) {
      statistics.evictions++;
      forget(pages.keys().next().value);
    }
  }
  return records ? entries : index;
}

export async function readNodeRecord(root, key) {
  if (!hash(key)) throw Error("invalid compiler node key");
  // A malformed newer loose record must not reveal an older flat or packed
  // version. Only absence falls through to the legacy storage placements.
  for (const file of [nodeRecordPath(root, key), path.join(root, "nodes", key + ".json")]) {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  let index;
  try {
    index = await loadPackedNodePage(root, key.slice(0, 3));
  } catch (error) {
    if (
      !error.code ||
      error.code === "ENOENT" ||
      error.code.startsWith("Z_") ||
      error.code === "ERR_BUFFER_TOO_LARGE"
    )
      throw Object.assign(Error("packed compiler node is unavailable"), { code: "ENOENT", cause: error });
    throw error;
  }
  const value = lookup(index, key);
  if (!value) throw Object.assign(Error("compiler node is missing"), { code: "ENOENT" });
  return value;
}
