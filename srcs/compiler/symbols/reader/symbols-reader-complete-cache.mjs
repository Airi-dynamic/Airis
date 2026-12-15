/** Completed normalized reader graphs; never resume old opaque LSP handles. */
import path from "node:path";
import {
  readSemanticCheckpoint as readFile,
  writeSemanticCheckpoint as atomicWrite,
} from "../../semantic/article/semantic-checkpoint-transaction.mjs";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { writeReaderCapture, readReaderCapture } from "./symbols-reader-capture.mjs";
export async function cachedCompleteReader({ cache, context, toolDigest, sources, beforeSave }, collect) {
  if (!cache) return collect();
  await beforeSave({ full: true });
  const identity = keyOf("complete-normalized-reader/2", context, toolDigest);
  const store = new ContentStore(cache),
    file = path.join(cache, "complete-readers", identity + ".json");
  const indexBytes = canonical({ kind: "completed-reader-context/1", context, toolDigest });
  const indexHash = await store.put(indexBytes);
  const index = { hash: indexHash, data: indexHash, bytes: Buffer.byteLength(indexBytes) };
  const byName = new Map([...sources.values()].map((source) => [source.name, source]));
  const validate = (features) => {
    // The collector further binds capabilities, limits and source identities
    // into its normalized context. It is not the incoming request context.
    if (
      !features.files ||
      !features.hierarchy ||
      !features.sourceIdentities ||
      !/^[a-f0-9]{64}$/u.test(features.context ?? "") ||
      features.toolDigest !== toolDigest ||
      features.readerFailure
    )
      throw Error("incomplete normalized reader capture");
    for (const [name, identity] of Object.entries(features.sourceIdentities)) {
      const source = byName.get(name);
      if (!source || source.hash !== identity.hash || source.bytes !== identity.bytes)
        throw Error("completed reader source identity changed: " + name);
    }
    const inspect = (value) => {
      if (!value || typeof value !== "object") return;
      if (value.status === "failed") throw Error("failed reader feature cannot be a complete capture");
      for (const [name, item] of Object.entries(value)) if (name !== "raw") inspect(item);
    };
    inspect(features);
  };
  let restored;
  try {
    const record = JSON.parse(await readFile(file));
    if (record.identity !== identity || record.completed !== true)
      throw Error("reader checkpoint is not complete");
    const features = await readReaderCapture(store, record.descriptor, {
      index,
      context: record.descriptor.context,
      toolDigest,
    });
    validate(features);
    restored = features;
  } catch (error) {
    console.error(
      `[symbols:cache] ${JSON.stringify({
        layer: "complete-reader",
        identity,
        status: "miss",
        reason: error.code === "ENOENT" ? "capture-missing" : "capture-invalid",
        detail: error.message,
      })}`,
    );
  }
  if (restored) {
    // Input-seal failures are not cache corruption. Never swallow one into a
    // miss and restart language-service work against the changed input.
    await beforeSave({ full: true });
    restored.completeCache = {
      status: "hit",
      semanticRpcRequests: 0,
      hierarchyRequests: 0,
      boundary: "Reuse normalized completed answers only; archived opaque data never enters a new request",
    };
    console.error(
      `[symbols:cache] ${JSON.stringify({ layer: "complete-reader", identity, status: "hit", semanticRpcRequests: 0 })}`,
    );
    return restored;
  }
  const features = await collect();
  validate(features);
  await beforeSave({ full: true });
  const descriptor = await writeReaderCapture(store, { index, features });
  await atomicWrite(
    file,
    canonical({
      identity,
      completed: true,
      descriptor,
      boundary: "Completed normalized answers, not a resumable language-server session",
    }),
  );
  return features;
}
