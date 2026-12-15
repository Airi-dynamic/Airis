/** Closed, completed native reader entries. Archived opaque handles are only
 * consumed by offline replay; a plan miss restarts normalization and gives the
 * entire affected entry a fresh live issuer. Never resumes a partial entry. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  readSemanticCheckpoint as readFile,
  writeSemanticCheckpoint as atomicWrite,
} from "../../../semantic/article/semantic-checkpoint-transaction.mjs";
import { keyOf, canonical } from "../../../storage/content-identity.mjs";
import { ContentStore } from "../../../storage/storage-access.mjs";
import { putRawQueryObject, readRawQueryObject } from "../../../storage/query/raw-query-codec.mjs";
import {
  readerReplay,
  ReaderReplayMiss,
  prepareReaderReplayInventory,
  retainReaderTranscriptSources,
} from "./symbols-lsp-reader-replay.mjs";

class EntryPlanMiss extends Error {
  constructor(entry, cause) {
    super("reader entry query plan changed: " + entry, { cause });
    this.entry = entry;
  }
}
const freezeRows = (rows) => Object.freeze(rows.map((row) => Object.freeze({ ...row })));
export async function cachedRawReaderEntries(
  {
    cache,
    context,
    sources,
    capabilities,
    names,
    transport,
    beforeSave,
    discardEntry,
    onEvent = () => {},
    importTranscript = false,
    lookahead = 0,
  },
  collect,
) {
  if (!cache) return collect(transport);
  if (!/^[a-f0-9]{64}$/u.test(context) || !names?.length || typeof discardEntry !== "function")
    throw Error("reader entries require a sealed context and explicit issuer cleanup");
  const store = new ContentStore(cache),
    selected = [...new Set(names)].sort(),
    allowed = new Set(selected);
  const rows = freezeRows(
    [...sources]
      .map(([absolute, source]) => ({
        uri: pathToFileURL(absolute).href,
        name: source.name,
        hash: source.hash,
        bytes: source.bytes,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  const inventoryIdentity = keyOf(rows.map(({ uri, ...row }) => row)),
    inventory = prepareReaderReplayInventory(sources);
  const bindingCache = new Map(),
    disabled = new Set(),
    metrics = {
      executedEntries: 0,
      replayedEntries: 0,
      delegatedRequests: 0,
      replayedRequests: 0,
      delegatedDiagnostics: 0,
      replayedDiagnostics: 0,
      planRestarts: 0,
    };
  let active, retainedBindings;
  const identityOf = (kind, name) =>
    keyOf("NativeReaderEntry/1", context, inventoryIdentity, capabilities, kind, name);
  const fileOf = (identity) => path.join(cache, "reader-entries", identity + ".json");
  // Receipts and captures are independent CAS reads (gunzip included). Read
  // upcoming ones concurrently instead of one per entry boundary, and prepare
  // fresh issuers for entries that will be collected live.
  const probes = new Map(),
    PROBE_WINDOW = Math.max(16, lookahead);
  const probe = (kind, name) => {
    const id = kind + ":" + name;
    let pending = probes.get(id);
    if (!pending) {
      pending = readEntry(identityOf(kind, name));
      pending.catch(() => {});
      probes.set(id, pending);
    }
    return pending;
  };
  async function readEntry(identity) {
    let receipt;
    try {
      receipt = JSON.parse(await readFile(fileOf(identity)));
    } catch (error) {
      if (error.code === "ENOENT") return { miss: "entry-not-collected" };
      throw error;
    }
    if (receipt.identity !== identity || receipt.completed !== true)
      throw Error("reader entry receipt is incomplete");
    try {
      const saved = await readRawQueryObject(store, receipt.capture);
      if (
        saved.schema !== "NativeReaderEntryCapture/1" ||
        saved.identity !== identity ||
        saved.inventoryIdentity !== inventoryIdentity
      )
        throw Error("reader entry context differs");
      const bindingKey = keyOf(saved.bindings);
      if (!bindingCache.has(bindingKey))
        bindingCache.set(
          bindingKey,
          (async () => {
            const bindings = await readRawQueryObject(store, saved.bindings);
            if (bindings.schema !== "ReaderEntrySourceInventory/1" || !Array.isArray(bindings.rows))
              throw Error("reader entry inventory missing");
            return freezeRows(bindings.rows);
          })(),
        );
      return { saved, bindings: await bindingCache.get(bindingKey) };
    } catch (error) {
      // A receipt naming an absent object is a miss: collect the entry again.
      if (error.code === "ENOENT") return { miss: "capture-missing", detail: error.message };
      throw error;
    }
  }
  const ahead = (name) => {
    if (importTranscript) return;
    const at = selected.indexOf(name);
    for (const next of selected.slice(at + 1, at + 1 + PROBE_WINDOW)) {
      const id = "file:" + next;
      if (disabled.has(id)) {
        if (lookahead) transport.prefetch?.(next);
        continue;
      }
      if (lookahead)
        probe("file", next).then(
          (found) => found.miss && transport.prefetch?.(next),
          () => {},
        );
      else probe("file", next);
    }
  };
  const retain = () =>
    (retainedBindings ??= (async () => {
      const capture = { schema: "CompleteRawLspReader/1", bindings: rows };
      const byName = new Map([...sources.values()].map((source) => [source.name, source]));
      await retainReaderTranscriptSources(store, capture, (row) => byName.get(row.name)?.text);
      return putRawQueryObject(store, { schema: "ReaderEntrySourceInventory/1", rows });
    })());
  const requireActive = () => {
    if (!active) throw Error("reader request outside a complete entry");
    return active;
  };
  const replayCall = async (method, ...args) => {
    const entry = requireActive();
    if (entry.replay) {
      try {
        return await entry.replay[method](...args);
      } catch (error) {
        if (error instanceof ReaderReplayMiss) throw new EntryPlanMiss(entry.id, error);
        throw error;
      }
    }
    return transport[method]?.(...args);
  };
  const hooks = {
    requestRecord: async (...args) => {
      const replay = Boolean(requireActive().replay),
        value = await replayCall("requestRecord", ...args);
      metrics[replay ? "replayedRequests" : "delegatedRequests"]++;
      return value;
    },
    diagnostics: async (...args) => {
      const replay = Boolean(requireActive().replay),
        value = await replayCall("diagnostics", ...args);
      metrics[replay ? "replayedDiagnostics" : "delegatedDiagnostics"]++;
      return value;
    },
    diagnosticBoundary: async (...args) => {
      const entry = requireActive(),
        value = await replayCall("diagnosticBoundary", ...args);
      entry.boundaries[args[0]] = value ?? null;
      return value;
    },
    onReaderEntry: async (event) => {
      if (
        !allowed.has(event.name) ||
        !["file", "workspace"].includes(event.kind) ||
        (event.kind === "workspace" && event.name !== selected[0])
      )
        throw Error("reader entry outside declared plan");
      const id = event.kind + ":" + event.name;
      if (event.phase === "begin") {
        if (active) throw Error("reader entry overlaps an unfinished issuer");
        const identity = identityOf(event.kind, event.name);
        active = {
          id,
          identity,
          kind: event.kind,
          name: event.name,
          boundaries: {},
          file: fileOf(identity),
        };
        ahead(event.name);
        if (disabled.has(id) || importTranscript) return;
        const found = await probe(event.kind, event.name);
        probes.delete(id);
        if (found.miss) {
          onEvent({
            id,
            status: "miss",
            reason: found.miss,
            ...(found.detail ? { detail: found.detail } : {}),
          });
          return;
        }
        const saved = found.saved;
        const capture = {
          schema: "CompleteRawLspReader/1",
          identity,
          capabilities,
          bindings: found.bindings,
          raw: saved.raw,
          diagnosticBoundaries: saved.diagnosticBoundaries,
        };
        active.replay = readerReplay(capture, { identity, sources, capabilities, inventory });
      } else if (event.phase === "complete") {
        const entry = requireActive();
        if (entry.id !== id || !Array.isArray(event.raw)) throw Error("reader entry completion differs");
        if (entry.replay) {
          try {
            entry.replay.finish();
          } catch (error) {
            if (error instanceof ReaderReplayMiss) throw new EntryPlanMiss(id, error);
            throw error;
          }
          metrics.replayedEntries++;
        } else {
          // Authenticate exact envelopes and rebasing before checkpointing.
          readerReplay(
            {
              schema: "CompleteRawLspReader/1",
              identity: entry.identity,
              capabilities,
              bindings: rows,
              raw: event.raw,
              diagnosticBoundaries: entry.boundaries,
            },
            { identity: entry.identity, sources, capabilities, inventory },
          );
          await beforeSave({ full: true });
          const capture = await putRawQueryObject(store, {
            schema: "NativeReaderEntryCapture/1",
            identity: entry.identity,
            inventoryIdentity,
            bindings: await retain(),
            raw: event.raw,
            diagnosticBoundaries: entry.boundaries,
          });
          await atomicWrite(entry.file, canonical({ identity: entry.identity, completed: true, capture }));
          metrics.executedEntries++;
        }
        onEvent({ id, status: entry.replay ? "replayed" : "completed", identity: entry.identity });
        active = null;
      } else throw Error("invalid reader entry phase");
    },
  };
  // Each entry can cause at most one restart. Real transport budgets remain in
  // the original provider; restarting never replenishes them or hides errors.
  for (;;) {
    try {
      const result = await collect({ ...transport, ...hooks });
      if (active) throw Error("reader collector returned an unfinished entry");
      return { ...result, entryReplay: { ...metrics, inventoryFiles: rows.length } };
    } catch (error) {
      let cause = error;
      while (cause && !(cause instanceof EntryPlanMiss)) cause = cause.cause;
      const failed = active;
      active = null;
      if (failed) await discardEntry(failed.name);
      if (!cause || disabled.has(cause.entry)) throw error;
      disabled.add(cause.entry);
      metrics.planRestarts++;
      onEvent({ id: cause.entry, status: "invalidated", reason: "query-plan-changed" });
    }
  }
}
