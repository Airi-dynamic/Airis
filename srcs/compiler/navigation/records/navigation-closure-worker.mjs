import "../../content/content-store-host.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { digest } from "../../storage/content-identity.mjs";
import { unwrapPayload, wrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  decodeNavigationRecord,
  NAVIGATION_RECORD_MAX_WIRE_BYTES,
  NAVIGATION_RECORD_MAX_PACK_BYTES,
} from "../../../src/shared/navigation/navigation-record-codec.mjs";
import { recordSemanticObject } from "../../storage/storage-observation.mjs";
import { NavigationCodecGraph } from "./navigation-codec.mjs";
import { validateRef, navigationResourceRefs } from "../navigation-protocol.mjs";
import { createNavigationCaptureWriter } from "../inputs/navigation-source-capture.mjs";
const graph = new NavigationCodecGraph(workerData.root);
let adoption;
const navigationAdopter = () =>
  (adoption ??= import("../navigation-adoption.mjs").then((module) => module.adoptNavigationBatch));
const capture = workerData.captureArena ? createNavigationCaptureWriter(workerData.captureArena) : null;
let maxPayloadBytes = 0;
const dynamicCpu = Boolean(workerData.cpuWindows),
  grants = new Map();
let windowSequence = 0;
// The parent already owns the retained delivery scope. Forward its private
// reference, and load its catalog only on a real loose miss under owned CPU.
const recover = graph.store.get.bind(graph.store);
let recoveryReady;
async function recoverPayload(hash) {
  if (workerData.navigationRecovery) {
    recoveryReady ??= import("../recovery/navigation-recovery.mjs").then((module) =>
      module.installNavigationRecoveryReference(workerData.navigationRecovery),
    );
    await recoveryReady;
  }
  return recover(hash);
}
async function withCpu(id, compute) {
  const window = ++windowSequence,
    grant = Promise.withResolvers();
  const key = id + ":" + window;
  grants.set(key, grant);
  try {
    parentPort.postMessage({ type: "cpu-request", id, window });
    await grant.promise;
    // Keep adoption's first module load under the same real CPU ticket as its
    // sync filesystem kernel. Edge SHA/decode/capture remains synchronous.
    try {
      return await compute();
    } finally {
      parentPort.postMessage({ type: "cpu-release", id, window });
    }
  } finally {
    grants.delete(key);
  }
}
function rawPayload(hash) {
  let payload;
  try {
    payload = readFileSync(graph.store.file(hash));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  graph.store.readMetrics.reads++;
  graph.store.readMetrics.bytes += payload.length;
  return payload;
}
function authenticateLoose(hash) {
  const payload = rawPayload(hash);
  if (!payload) return null;
  graph.store.readMetrics.digests++;
  return digest(payload) === hash ? payload : null;
}
function authenticatePack({ hash, file, output }) {
  for (const candidate of [output, file]) {
    if (!candidate) continue;
    try {
      const bytes = readFileSync(candidate);
      if (bytes.length > NAVIGATION_RECORD_MAX_WIRE_BYTES || digest(bytes) !== hash) continue;
      const pack = unwrapPayload(bytes);
      if (pack.length > NAVIGATION_RECORD_MAX_PACK_BYTES || !wrapPayload(pack).equals(bytes)) continue;
      const members = [];
      for (let offset = 0; offset < pack.length;) {
        const length = pack.readUInt32LE(offset + 4);
        const { gzip } = decodeNavigationRecord(pack.subarray(offset, offset + length), hash);
        members.push(digest(wrapPayload(gzip)));
        offset += Math.ceil(length / 3) * 3;
      }
      return members;
    } catch {
      // A disposable copy can disappear. Unproved hashes use the ordinary
      // loose reader and its recovery path.
    }
  }
  return [];
}
function decodeEdges(ref, payload) {
  if (!payload) throw Error(`missing/corrupt navigation object ${ref.hash}`);
  recordSemanticObject(graph.store.root, ref.hash);
  const bytes = gunzipSync(unwrapPayload(payload), { maxOutputLength: ref.bytes });
  if (bytes.length !== ref.bytes || digest(bytes) !== ref.data)
    throw Error("navigation payload digest mismatch");
  graph.counters.reads++;
  const edges = navigationResourceRefs(graph.decode(bytes));
  maxPayloadBytes = Math.max(maxPayloadBytes, payload.byteLength);
  capture?.(ref.hash, payload);
  return edges;
}
async function readEdges(id, refs) {
  const edges = [];
  for (let cursor = 0; cursor < refs.length;) {
    // A dedicated lane owns the read and decode of many small objects.
    // In overlap mode each bounded window returns its CPU ticket so document
    // and index work can share the cores.
    const readWindow = async () => {
      let bytes = 0;
      const end = Math.min(cursor + 32, refs.length);
      while (cursor < end && bytes < 8 * 2 ** 20) {
        const ref = refs[cursor++];
        validateRef(ref);
        // A corrupt loose object may still have authenticated bytes in the
        // retained delivery. Use exactly the same recovery as on a miss.
        const payload = authenticateLoose(ref.hash) ?? (await recoverPayload(ref.hash));
        edges.push(decodeEdges(ref, payload));
        bytes += payload.byteLength;
      }
    };
    if (dynamicCpu) await withCpu(id, readWindow);
    else await readWindow();
  }
  return edges;
}
parentPort.on("message", async (message) => {
  if (message.type === "cpu-grant") {
    grants.get(message.id + ":" + message.window)?.resolve();
    return;
  }
  const { id, refs, concurrency = 1, method = "edges", targetRoot } = message;
  const started = performance.now(),
    before = graph.counters.reads;
  try {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      throw Error("invalid navigation worker I/O quota");
    let edges;
    if (method === "authenticatePacks") {
      const read = () => refs.map(authenticatePack);
      edges = dynamicCpu ? await withCpu(id, read) : read();
    } else if (method === "authenticate") {
      edges = [];
      for (let cursor = 0; cursor < refs.length; cursor += 32) {
        const authenticate = () => {
          for (const hash of refs.slice(cursor, cursor + 32))
            edges.push(authenticateLoose(hash)?.length ?? null);
        };
        if (dynamicCpu) await withCpu(id, authenticate);
        else authenticate();
      }
    } else if (method === "adopt") {
      if (!dynamicCpu) {
        const adoptNavigationBatch = await navigationAdopter();
        edges = adoptNavigationBatch(workerData.root, targetRoot, refs);
      } else {
        edges = [];
        // Sync link/read/copy/rename waits remain conservatively charged to
        // this real CPU ticket. This path does not claim IO/CPU separation.
        for (let cursor = 0; cursor < refs.length; cursor += 256)
          edges.push(
            ...(await withCpu(id, async () => {
              const adoptNavigationBatch = await navigationAdopter();
              return adoptNavigationBatch(workerData.root, targetRoot, refs.slice(cursor, cursor + 256));
            })),
          );
      }
    } else {
      if (method !== "edges") throw Error("unknown navigation worker operation");
      edges = await readEdges(id, refs);
    }
    parentPort.postMessage({
      id,
      edges,
      maxPayloadBytes,
      reads: graph.counters.reads - before,
      elapsedMs: performance.now() - started,
    });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: serializeError(error),
      reads: graph.counters.reads - before,
      elapsedMs: performance.now() - started,
    });
  }
});
parentPort.postMessage({ type: "ready" });
