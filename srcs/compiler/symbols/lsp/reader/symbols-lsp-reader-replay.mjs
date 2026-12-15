/** Complete reader raw transcripts, independent of normalization code.
 * Opaque hierarchy data is consumed only inside this offline replay. A miss
 * discards the replay; no archived handle is ever sent to a live server. */
import path from "node:path";
import {
  readSemanticCheckpoint as readFile,
  writeSemanticCheckpoint as atomicWrite,
} from "../../../semantic/article/semantic-checkpoint-transaction.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { keyOf, canonical, digest } from "../../../storage/content-identity.mjs";
import { ContentStore } from "../../../storage/storage-access.mjs";
import { readRawQueryObject, putRawQueryBytes } from "../../../storage/query/raw-query-codec.mjs";
import { putRawObjectComposition } from "../../../storage/query/raw-query-object.mjs";
import { packRawRecordPages, isDeferredRaw } from "../../../reader/proofs/reader-raw-pages.mjs";
import { importRetainedRawPages } from "../../../reader/proofs/reader-owned-raw.mjs";
import { readerCapturedResult } from "./symbols-lsp-reader-response.mjs";

// Equal protocol values need no serialization. Keep canonical JSON equality
// for representation differences such as a missing versus undefined field.
const same = (a, b) => isDeepStrictEqual(a, b) || keyOf(a) === keyOf(b);
const uriKey = (uri) =>
  typeof uri === "string" && uri.startsWith("file:") ? pathToFileURL(fileURLToPath(uri)).href : uri;
function translate(value, mapping, key) {
  if (key === "data") return value;
  if (Array.isArray(value)) return value.map((item) => translate(item, mapping, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, translate(item, mapping, name)]),
    );
  return ["uri", "targetUri"].includes(key) && typeof value === "string"
    ? (mapping.get(uriKey(value)) ?? value)
    : value;
}
function bindings(sources) {
  return [...sources].map(([absolute, source]) => ({
    uri: pathToFileURL(absolute).href,
    name: source.name,
    ...(source.language ? { language: source.language } : {}),
    hash: source.hash,
    bytes: source.bytes,
  }));
}
// One frozen inventory witness per collection. Entry transcripts share its
// immutable binding array; SDK inventory validation is not repeated per entry.
export function prepareReaderReplayInventory(sources) {
  const current = new Map(bindings(sources).map((row) => [row.name, row])),
    verified = new WeakMap();
  return {
    sources,
    verify(rows) {
      if (verified.has(rows)) return verified.get(rows);
      const previous = new Map(),
        mapping = new Map();
      if (current.size !== rows.length) throw Error("reader transcript source inventory differs");
      for (const row of rows) {
        const target = current.get(row.name);
        if (!target || target.hash !== row.hash || target.bytes !== row.bytes || previous.has(row.name))
          throw Error("reader transcript source bytes differ");
        previous.set(row.name, row);
        mapping.set(uriKey(row.uri), target.uri);
      }
      const result = {
        previous,
        mapping,
        knownOrigins: new Map(rows.map((row) => [uriKey(row.uri), [row.uri, row.name, row.hash]])),
      };
      if (Object.isFrozen(rows) && rows.every(Object.isFrozen)) verified.set(rows, result);
      return result;
    },
  };
}
function usedOrigins(record, known) {
  const origins = new Map(
    (record.origins ?? []).map(([uri, name, hash]) => [uriKey(uri), [uri, name, hash]]),
  );
  const used = new Map();
  const visit = (value, key) => {
    if (key === "data") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
      return;
    }
    if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) visit(item, name);
      return;
    }
    if (["uri", "targetUri"].includes(key) && typeof value === "string") {
      const target = origins.get(uriKey(value)) ?? known.get(uriKey(value));
      if (target) used.set(target[0], target);
    }
  };
  visit(record.capture.request.params);
  visit(record.capture.response.result);
  return [...used.values()];
}
export class ReaderReplayMiss extends Error {}

/** Own the exact input bytes before publishing a durable transcript pointer.
 * Older transcripts may be upgraded only through an explicit byte resolver;
 * their paths or hashes alone never prove that a source object is retained. */
export async function retainReaderTranscriptSources(store, capture, load) {
  if (capture?.schema !== "CompleteRawLspReader/1" || !Array.isArray(capture.bindings))
    throw Error("invalid reader transcript source inventory");
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, capture.bindings.length) }, async () => {
      for (;;) {
        const row = capture.bindings[cursor++];
        if (!row) return;
        const bytes = (await store.get(row.hash)) ?? (await load(row));
        // Empty SDK package markers are real frozen sources, not missing input.
        if (
          bytes === null ||
          bytes === undefined ||
          Buffer.byteLength(bytes) !== row.bytes ||
          digest(bytes) !== row.hash
        )
          throw Error("reader transcript source bytes differ: " + row.name);
        await store.put(bytes);
      }
    }),
  );
  return { ...capture, sourceStorage: "cas/1" };
}

/** Authenticate both original JSON-RPC envelopes and the stored rebased view.
 * Converted feature records do not stand in for missing protocol responses. */
export function readerReplay(capture, { identity, sources, capabilities, inventory }) {
  if (
    capture?.schema !== "CompleteRawLspReader/1" ||
    capture.identity !== identity ||
    !same(capture.capabilities, capabilities) ||
    !Array.isArray(capture.bindings) ||
    !Array.isArray(capture.raw) ||
    !capture.diagnosticBoundaries ||
    typeof capture.diagnosticBoundaries !== "object"
  )
    throw Error("invalid complete reader transcript");
  if (inventory && inventory.sources !== sources)
    throw Error("reader replay inventory belongs to different sources");
  const { previous, mapping, knownOrigins } = (inventory ?? prepareReaderReplayInventory(sources)).verify(
    capture.bindings,
  );
  for (const row of capture.raw) {
    if (row.method === "textDocument/publishDiagnostics") {
      if (
        !mapping.has(uriKey(row.params?.uri)) ||
        !Array.isArray(row.params?.diagnostics) ||
        (row.params.version !== undefined && row.params.version !== 1)
      )
        throw Error("invalid archived push diagnostics");
      continue;
    }
    if (!row.capture) throw Error("result-only records cannot certify raw reader replay");
    let params = row.capture.request?.params;
    const original = readerCapturedResult(row.capture, row.method, params);
    let response = original;
    if (row.reused) {
      if (!Array.isArray(row.origins) || !same(original, row.originalResponse))
        throw Error("reader replay original response differs");
      const origins = new Map();
      for (const [uri, name, hash] of row.origins) {
        const target = previous.get(name);
        if (!target || target.hash !== hash) throw Error("reader replay cached origin differs");
        origins.set(uriKey(uri), target.uri);
      }
      params = translate(params, origins);
      response = translate(response, origins);
    }
    if (!same(params, row.params) || !same(response, row.response))
      throw Error("reader replay view differs from raw protocol");
  }
  let at = 0,
    requests = 0;
  const take = (method, params) => {
    const row = capture.raw[at];
    if (!row || row.method !== method || (params && !same(translate(row.params, mapping), params)))
      throw new ReaderReplayMiss("reader query plan differs at " + at + ": " + method);
    at++;
    return row;
  };
  return {
    session: { capabilities: capture.capabilities },
    requestRecord: async (method, params) => {
      const row = take(method, params);
      requests++;
      // This is not a stateless cache hit: its original session-local data is
      // replayed in a closed transcript, never admitted to live requestRecord.
      return {
        response: translate(row.response, mapping),
        capture: row.capture,
        reused: true,
        originalResponse: readerCapturedResult(row.capture, row.method, row.capture.request.params),
        // Only this request's referenced sources belong in its evidence. Copying
        // the whole SDK inventory into every row makes replay O(RPCs × SDK files)
        // and can exhaust a byte budget even when the original capture fitted.
        origins: usedOrigins(row, knownOrigins),
      };
    },
    diagnostics: async (uri) => {
      const row = take("textDocument/publishDiagnostics");
      const value = translate(row.params, mapping);
      if (uriKey(value.uri) !== uriKey(uri)) throw new ReaderReplayMiss("reader diagnostic query differs");
      return value;
    },
    diagnosticBoundary: async (name) => {
      if (!Object.hasOwn(capture.diagnosticBoundaries, name))
        throw new ReaderReplayMiss("reader diagnostic boundary missing");
      return capture.diagnosticBoundaries[name];
    },
    finishFile: async () => {},
    finish: () => {
      if (at !== capture.raw.length) throw new ReaderReplayMiss("reader transcript has unconsumed responses");
      return {
        status: "raw-replay",
        semanticRpcRequests: 0,
        hierarchyRequests: 0,
        replayedRequests: requests,
      };
    },
  };
}

/** collect receives transport overrides only; caller retains its actual
 * converter, budgets, input seal and frozen source registry. */
export async function cachedRawLspReader(
  { cache, identity, sources, capabilities, beforeSave, diagnosticBoundary, onPersistence },
  collect,
) {
  if (!cache) return collect({});
  if (!/^[a-f0-9]{64}$/u.test(identity)) throw Error("invalid raw reader context");
  const store = new ContentStore(cache),
    file = path.join(cache, "complete-raw-readers", identity + ".json");
  await beforeSave({ full: true });
  let replay;
  try {
    const receipt = JSON.parse(await readFile(file));
    if (receipt.identity !== identity || receipt.completed !== true)
      throw Error("incomplete raw reader receipt");
    replay = readerReplay(await readRawQueryObject(store, receipt.capture), {
      identity,
      sources,
      capabilities,
    });
  } catch (error) {
    console.error(
      "[symbols:cache] " +
        JSON.stringify({
          layer: "complete-raw-reader",
          identity,
          status: "miss",
          reason: error.code === "ENOENT" ? "capture-missing" : "capture-invalid",
          detail: error.message,
        }),
    );
  }
  if (replay) {
    try {
      const { finish, ...overrides } = replay;
      const result = await collect({ ...overrides, rawTranscriptReplay: true }),
        metrics = finish();
      await beforeSave({ full: true });
      console.error(
        "[symbols:cache] " + JSON.stringify({ layer: "complete-raw-reader", identity, ...metrics }),
      );
      return { ...result, rawReplay: metrics };
    } catch (error) {
      // Normalization errors and input-seal failures are real errors, not an
      // excuse to repeat all RPCs. Only a changed query plan can fall back.
      let cause = error;
      while (cause && !(cause instanceof ReaderReplayMiss)) cause = cause.cause;
      if (!cause) throw error;
      console.error(
        "[symbols:cache] " +
          JSON.stringify({
            layer: "complete-raw-reader",
            identity,
            status: "miss",
            reason: "query-plan-changed",
            detail: cause.message,
          }),
      );
    }
  }
  const boundaries = {};
  const features = await collect({
    diagnosticBoundary: async (...args) => {
      const answer = await diagnosticBoundary?.(...args);
      boundaries[args[0]] = answer ?? null;
      return answer;
    },
  });
  // Completed normalized units did not re-execute diagnostic hooks. Their
  // owned boundary evidence must still complete this new raw transcript.
  for (const [name, boundary] of Object.entries(features.nativeEntryDiagnosticBoundaries ?? {})) {
    if (Object.hasOwn(boundaries, name) && !same(boundaries[name], boundary))
      throw Error("retained native diagnostic boundary differs");
    boundaries[name] = boundary;
  }
  let capture = {
    schema: "CompleteRawLspReader/1",
    identity,
    capabilities,
    bindings: bindings(sources),
    diagnosticBoundaries: boundaries,
    raw: features.raw,
  };
  // Deferred sequences are issued by the closed, verified native unit store.
  // Their raw envelopes were checked before that unit was published. Do not
  // decode every old response just to attach the same evidence to a new scope.
  if (!isDeferredRaw(capture.raw)) readerReplay(capture, { identity, sources, capabilities });
  await beforeSave({ full: true });
  const byName = new Map([...sources.values()].map((source) => [source.name, source]));
  capture = await retainReaderTranscriptSources(store, capture, (row) => byName.get(row.name)?.text);
  // Keep the wire value CompleteRawLspReader/1. The storage root now attaches
  // ordered pages, so retained-unit producers can subsequently reuse them.
  const { raw: records, ...base } = capture;
  const retained = await importRetainedRawPages(store, records),
    pages = retained ?? (await packRawRecordPages(store, records));
  const reference = await putRawObjectComposition(store, base, [{ name: "raw", ...pages }], {
    storeBase: (bytes) => putRawQueryBytes(store, bytes),
  });
  await atomicWrite(file, canonical({ identity, completed: true, capture: reference }));
  await onPersistence?.({
    schema: "ReaderRawPersistence/1",
    records: records.length,
    pages: pages.pages.length,
    encodedRecords: retained ? 0 : records.length,
    retainedRecords: retained ? records.length : 0,
  });
  return features;
}
