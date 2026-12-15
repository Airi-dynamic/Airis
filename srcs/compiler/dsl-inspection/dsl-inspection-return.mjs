import { logicalOutputsAvailable } from "../logical/storage/logical-output-entries.mjs";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { semanticSnapshotClosure, closureKey } from "../storage/dependencies/algorithm-keys.mjs";
import { readDocumentArtifact } from "../document/input/document-cache.mjs";
import { captureDocumentPlan, documentPlanUnitContaining } from "../kernel/document-runtime.mjs";
import { semanticContributions } from "../semantic/article/semantic-contributions.mjs";
import { LogicalOutputCatalog, logicalOutputEntries } from "../logical/storage/logical-output-catalog.mjs";
import { LogicalAddressWriter } from "../logical/composition/logical-addresses.mjs";
import { LogicalRangeWriter } from "../logical/storage/logical-range-writer.mjs";
import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { publishContentBatch } from "../content/content-publication-buffer.mjs";

/** A separate metadata projection keeps original inspection text immutable.
 * Its destinations come from the ordinary source's accepted author plan and
 * published page receipt, never from stripping the inspector's namespace. */
export async function prepareDslInspectionReturns({
  root,
  inventory,
  session,
  sourceFor,
  signal,
  onProgress,
}) {
  const store = session.store,
    snapshot = new InputSnapshot(),
    closure = await semanticSnapshotClosure(root, snapshot, [fileURLToPath(import.meta.url)]),
    implementation = closureKey(root, closure),
    catalog = await LogicalOutputCatalog.open(store, signal),
    pending = new Map();
  let bytes = 0;
  const emit = (payload, hash) => {
    if (!pending.has(hash)) bytes += payload.length;
    pending.set(hash, payload);
    const file = logicalAddressFile(hash);
    catalog.includeOutput(file, hash);
    return file;
  };
  const drain = async (force = false) => {
    if (!force && bytes < 1024 ** 2 && pending.size < 1024) return;
    await publishContentBatch(store, pending, signal);
    pending.clear();
    bytes = 0;
  };
  const rows = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
    index = new LogicalAddressWriter({
      store,
      signal,
      emit: (_bytes, hash) => {
        const file = logicalAddressFile(hash);
        catalog.includeOutput(file, hash);
        return file;
      },
    });
  let count = 0;
  try {
    for (const source of inventory.sources(signal)) {
      signal?.throwIfAborted();
      const origin = await sourceFor(source, signal);
      const product = await session.node(
        "dsl-inspection-source-return",
        1,
        { source: source.identity, digest: source.digest, origin },
        [implementation],
        () => storeSourceReturns({ store, inventory, source, origin, signal }),
        {
          signal,
          restore: async (value) => {
            return logicalOutputsAvailable(store, value.outputs, signal);
          },
        },
      );
      for await (const [file, hash] of logicalOutputEntries(store, product.value.outputs, signal))
        catalog.includeOutput(file, hash);
      rows.append(product.value.source);
      await index.append(source.identity, count++);
      await drain();
      onProgress?.({ completed: count, total: inventory.manifest.documents, source: source.identity });
    }
    const reference = { root: rows.finish(), index: await index.finish() };
    await drain(true);
    return { reference, outputs: await catalog.finish() };
  } finally {
    await index.dispose();
    await catalog.dispose();
  }
}

async function storeSourceReturns({ store, inventory, source, origin, signal }) {
  const compiled = await readDocumentArtifact(store, origin.document, {
      sourceDigest: source.digest,
      commentReview: origin.commentReview,
      includePlan: true,
      signal,
    }),
    plan = captureDocumentPlan(compiled.documentPlan),
    bindings = new Map();
  for (const { part } of semanticContributions(compiled.semanticDocument)) {
    const start = part.sourcePosition?.start.offset;
    if (start === undefined) continue;
    for (const binding of part.sourceBindings ?? [])
      bindings.set(JSON.stringify([start + binding.from, start + binding.to, binding.kind]), binding.target);
  }
  const catalog = await LogicalOutputCatalog.open(store, signal),
    pending = new Map();
  let bytes = 0;
  const emit = (payload, hash) => {
    if (!pending.has(hash)) bytes += payload.length;
    pending.set(hash, payload);
    const file = logicalAddressFile(hash);
    catalog.includeOutput(file, hash);
    return file;
  };
  const drain = async (force = false) => {
    if (!force && bytes < 1024 ** 2 && pending.size < 1024) return;
    await publishContentBatch(store, pending, signal);
    pending.clear();
    bytes = 0;
  };
  const rows = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
    index = new LogicalAddressWriter({
      store,
      signal,
      emit: (_bytes, hash) => {
        const file = logicalAddressFile(hash);
        catalog.includeOutput(file, hash);
        return file;
      },
    });
  let count = 0;
  try {
    for await (const record of inventory.records({ source: source.identity, signal })) {
      const author = documentPlanUnitContaining(plan, record.start);
      if (!author || record.end > author.end)
        throw Error("DSL 返回位置不属于已接受的原文单元：" + source.identity);
      const target = bindings.get(JSON.stringify([record.start, record.end, record.type]));
      rows.append({
        key: record.key,
        fragment: target ?? author.section,
        kind: target ? "block" : author.section ? "section" : "page",
      });
      await index.append(record.key, count++);
      await drain();
    }
    const reference = {
      source: source.identity,
      digest: source.digest,
      page: origin.page,
      pageDigest: origin.pageDigest,
      root: rows.finish(),
      index: await index.finish(),
    };
    await drain(true);
    return { source: reference, outputs: await catalog.finish() };
  } finally {
    await index.dispose();
    await catalog.dispose();
  }
}
