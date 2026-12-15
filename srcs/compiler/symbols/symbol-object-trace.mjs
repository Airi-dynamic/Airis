/** Authenticated, read-only traversal of loose symbol objects. */
import { availableParallelism } from "node:os";
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { sha } from "../storage/cache/storage-lifecycle.mjs";
import { runWorkerTask } from "../execution/workers/run-worker-task.mjs";
import {
  RAW_QUERY_EXPANSION_LIMIT,
  readRawQueryBytes,
  storedRawQueryPages,
} from "../storage/query/raw-query-codec.mjs";
const hexadecimal = new Uint8Array(256);
for (const byte of Buffer.from("0123456789abcdef")) hexadecimal[byte] = 1;
// Equivalent byte boundaries to NAMED, without allocating a second string
// the size of an expanded query. A non-hex byte rules out every 64-byte
// address spanning it, so jump directly to the next possible end.
function* symbolObjectAddresses(bytes) {
  for (let end = 63; end < bytes.length;) {
    let i = end;
    while (i > end - 64 && hexadecimal[bytes[i]]) i--;
    if (i === end - 64) {
      if (!hexadecimal[bytes[i]] && !hexadecimal[bytes[end + 1]])
        yield bytes.toString("latin1", end - 63, end + 1);
      while (hexadecimal[bytes[end + 1]]) end++;
      end += 65;
    } else end = i + 64;
  }
}

const prefix = (hash) => Number.parseInt(hash.slice(0, 6), 16);
export async function readSymbolBatch({ root, hashes, hints }, visit) {
  const names = new Set(),
    oversized = [];
  let scannedBytes = 0,
    expanded = 0;
  const blob = (hash) => path.join(root, hash.slice(0, 2), hash);
  const store = {
    get(hash) {
      const bytes = readFileSync(blob(hash));
      if (sha(bytes) !== hash) throw Error("damaged live symbol cache object: " + hash);
      scannedBytes += bytes.length;
      return bytes;
    },
  };
  const trace = (bytes) => {
    for (const name of symbolObjectAddresses(bytes)) {
      if (visit) visit(name);
      else if (hints[prefix(name)]) names.add(name);
    }
  };
  for (const hash of hashes) {
    if (hints && lstatSync(blob(hash)).size > RAW_QUERY_EXPANSION_LIMIT) {
      oversized.push(hash);
      continue;
    }
    let bytes = store.get(hash);
    if (bytes[0] === 31 && bytes[1] === 139) {
      bytes = gunzipSync(bytes, { maxOutputLength: RAW_QUERY_EXPANSION_LIMIT });
      expanded++;
    }
    trace(bytes);
    // The manifest already names each page, so the normal traversal
    // handles page bodies. Scan the seams too, in page order, retaining
    // only the overlap needed for an address and its byte boundaries.
    const pages = storedRawQueryPages(bytes);
    if (pages) {
      let tail;
      for (const page of pages) {
        const part = await readRawQueryBytes(store, page.ref);
        if (part.length !== page.bytes) throw Error("invalid raw query page length");
        if (page.ref.encoding === "gzip") expanded++;
        if (tail) trace(Buffer.concat([tail, part.subarray(0, 64)]));
        tail = part.subarray(-64);
      }
    }
  }
  return { names, oversized, scannedBytes, expanded };
}

export async function traceSymbolObjects(root, hashes, visit, { present, alive, candidates, snapshots }) {
  const lanes = Math.min(
    6,
    Math.floor(availableParallelism() / 2),
    Math.floor(process.availableMemory() / (512 * 2 ** 20)),
    Math.floor(hashes.length / 8192),
  );
  if (lanes < 2) return readSymbolBatch({ root, hashes }, visit);
  // Only unvisited blobs, unresolved head names and workspace digests can
  // add work. Store their 24-bit prefixes once across all lanes. Collisions
  // send extra names to the coordinator for exact membership checks.
  const hints = new Uint8Array(new SharedArrayBuffer(1 << 24));
  for (const name of present) if (!alive.has(name)) hints[prefix(name)] = 1;
  for (const name of candidates.keys()) hints[prefix(name)] = 1;
  for (const name of snapshots) hints[prefix(name)] = 1;
  const file = new URL("./symbol-object-trace-worker.mjs", import.meta.url);
  let scannedBytes = 0,
    expanded = 0;
  const oversized = [];
  // Bound copied names and worker results even for a multi-million file cache.
  const width = Math.min(65536, Math.ceil(hashes.length / lanes));
  hashes.sort();
  for (let begin = 0; begin < hashes.length;) {
    const work = [];
    for (let lane = 0; lane < lanes && begin < hashes.length; lane++, begin += width)
      work.push(
        runWorkerTask(file, { root, hashes: hashes.slice(begin, begin + width), hints }, { execArgv: [] }),
      );
    for (const outcome of await Promise.allSettled(work)) {
      if (outcome.status === "rejected") throw outcome.reason;
      const value = outcome.value;
      scannedBytes += value.scannedBytes;
      expanded += value.expanded;
      for (const name of value.names) visit(name);
      for (const hash of value.oversized) oversized.push(hash);
    }
  }
  const rest = await readSymbolBatch({ root, hashes: oversized }, visit);
  return { scannedBytes: scannedBytes + rest.scannedBytes, expanded: expanded + rest.expanded };
}
