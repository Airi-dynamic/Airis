import { minimapFragmentPackingRecipe } from "../source/minimap-fragment-pack-recipe.mjs";
import path from "node:path";
import { readFile, lstat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { stampPageVersion } from "../../../scripts/page/page-version.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import {
  nativeMinimapRequest,
  verifyNativeMinimapRequest,
  nativeMinimapSidecar,
  nativeMinimapInstallerKey,
  nativeMinimapLoader,
  nativeMinimapLoaderFile,
} from "./minimap-native-request.mjs";
import { nativeMinimapProducer } from "../browser/minimap-native-producer.mjs";
import { prepareLiveMinimapDelivery } from "./minimap-live-delivery.mjs";
import { forkReceiptStats } from "../../output/receipts/receipt-stats.mjs";
import { commitOutputs, outputsValidEach, statsRevision, writeReceipt } from "../../output/transaction.mjs";
import { composeOutputManifests, outputManifestEntries } from "../../output/output-manifest.mjs";
import { minimapOutputOwnership } from "./minimap-output-ownership.mjs";
import { diffOutputManifests } from "../../output/manifest-delta.mjs";
import { prepareDerivedCommandPublication } from "../../output/derived-command-publication.mjs";
import {
  pinOutputCommandInputs,
  pinTransactionCommandInputs,
} from "../../command/inputs/command-output-input-pins.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { withPublicationOutputsIdentity } from "../../publication/delivery/publication-output-identity.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";

const nativePreparations = new WeakMap();
const nativePublicationRecipe = async (production) =>
  keyOf(
    "native-minimap-publication/1",
    production.key,
    nativeMinimapInstallerKey,
    await minimapFragmentPackingRecipe(),
  );

/** The caller holds the site's build lock and has authenticated this receipt.
 * Check unchanged bodies and their shared immutable products in one sweep,
 * before any page publication advances the receipt. Reuse needs the exact
 * body hash and owned producer recipe, so no HTML expansion is needed. */
export async function reuseNativeMinimapPages({
  pages,
  accepted,
  producer,
  session,
  outputRoot,
  stateFile,
  signal,
  completedStages,
}) {
  signal?.throwIfAborted();
  const production = nativeMinimapProducer(producer),
    recipe = await nativePublicationRecipe(production);
  const candidates = pages.filter(([page, pageHash]) => {
    const previous = accepted.minimap?.[page];
    return previous?.format === "native/1" && previous.recipe === recipe && previous.pageHash === pageHash;
  });
  if (!candidates.length) return { receipt: accepted, pages: new Set(), reports: [] };
  await production.assertCurrent();
  // Compose through the ordinary ownership oracle: a shared pathname must
  // carry one digest before validation can reuse its single inode observation.
  const outputs = composeOutputManifests(
    Object.freeze(Object.fromEntries(candidates)),
    ...candidates.map(([page]) => accepted.minimap[page].outputs),
  );
  const observedStats = forkReceiptStats(accepted.stats ?? {}),
    beforeStats = statsRevision(observedStats);
  const selected = outputManifestEntries(outputs),
    checked = await outputsValidEach(outputRoot, selected, observedStats);
  signal?.throwIfAborted();
  await production.assertCurrent();
  const valid = new Map(selected.map(([file], index) => [file, checked[index]])),
    reused = new Set(),
    reports = [],
    damagedPages = [];
  const damagedHashes = new Set();
  for (const [page, pageHash] of candidates) {
    if (!valid.get(page)) throw Error("Page changed after formal build: " + page);
    const record = accepted.minimap[page],
      damaged = Object.entries(record.outputs).filter(([file]) => !valid.get(file));
    if (!damaged.length) {
      reused.add(page);
      reports.push({ page, reused: true, repaired: 0 });
      continue;
    }
    const pointer = nativeMinimapLoaderFile(record);
    // A repair restores only the same producer's immutable pixels and loader.
    // Body ownership is never adopted into this transaction.
    if (!damaged.every(([file, hash]) => file === pointer || file === "reading-map/" + hash + ".bin"))
      continue;
    damagedPages.push({ page, pageHash, pointer, damaged });
    for (const [, hash] of damaged) damagedHashes.add(hash);
  }
  const hashes = [...damagedHashes],
    present = await mapBoundedIO(hashes, 16, (hash) => session.store.has(hash), { signal }),
    available = new Set(hashes.filter((_, index) => present[index])),
    updates = new Map(),
    repairable = [];
  for (const row of damagedPages)
    if (row.damaged.every(([, hash]) => available.has(hash))) {
      repairable.push(row);
      for (const [file, hash] of row.damaged) updates.set(file, hash);
    }
  let next = statsRevision(observedStats) === beforeStats ? accepted : { ...accepted, stats: observedStats };
  for (const [page, pageHash] of candidates) {
    const record = accepted.minimap[page];
    if (
      record.product?.completedStages ||
      (!reused.has(page) && !repairable.some((row) => row.page === page))
    )
      continue;
    const stages = await completedStages?.(page, pageHash);
    if (stages)
      next = {
        ...next,
        minimap: {
          ...next.minimap,
          [page]: { ...record, product: { ...record.product, completedStages: stages } },
        },
      };
  }
  if (updates.size) {
    // Match the existing per-page repair's final body check, without reading
    // unchanged HTML again. The exclusive build lock spans this whole command.
    const bodyValid = await outputsValidEach(
      outputRoot,
      repairable.map((row) => [row.page, row.pageHash]),
      observedStats,
    );
    for (const [index, row] of repairable.entries())
      if (!bodyValid[index]) throw Error("Page changed during minimap build: " + row.page);
    await production.assertCurrent();
    signal?.throwIfAborted();
    const previous = { ...accepted, stats: observedStats };
    next = { ...next, stats: observedStats };
    await commitOutputs({
      root: outputRoot,
      stateFile,
      store: session.store,
      previous,
      next,
      updates: Object.fromEntries(updates),
      commitLast: repairable.map((row) => row.pointer).filter((file) => updates.has(file)),
      liveOutputs: composeOutputManifests(
        next.root.outputs,
        ...Object.values(next.collections).map((c) => c.outputs),
      ),
      signal,
    });
    for (const row of repairable) {
      reused.add(row.page);
      reports.push({ page: row.page, reused: true, repaired: row.damaged.length });
    }
  } else if (next !== accepted) await writeReceipt(stateFile, next);
  return { receipt: next, pages: reused, reports };
}

/** A rebuilt body can retire the old minimap receipt before physical GC.
 * Adopt only this request's byte-identical native products, retaining their
 * actual pre-transaction bytes for rollback. Unrelated files stay unowned. */
async function existingNativeOutputs({
  root,
  outputs,
  previous,
  pointer,
  pointers = new Set([pointer]),
  stats,
  signal,
}) {
  const adopted = {};
  pointers = new Set(pointers);
  // Adopted files will not enter the transaction's mutation list. Preserve its
  // existing real-parent requirement before reading that directory's bytes.
  const parent = path.join(root, "reading-map"),
    directory = await lstat(parent).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (!directory) return adopted;
  if (!directory.isDirectory()) throw Error("Refusing non-directory native minimap output parent: " + parent);
  await mapBoundedIO(
    Object.entries(outputs).filter(([file]) => previous[file] === undefined),
    16,
    async ([file, hash]) => {
      const native = /^reading-map\/([a-f0-9]{64})\.bin$/u.exec(file);
      if (!pointers.has(file) && (!native || native[1] !== hash)) return;
      const target = path.join(root, file),
        info = await lstat(target, { bigint: true }).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (!info) return;
      if (!info.isFile()) throw Error("Refusing non-file native minimap output: " + file);
      const stamp = fileStamp(info),
        stable = stableTimestamp(info);
      if (digest(await readFile(target)) !== hash)
        throw Error("Native minimap output collision with different bytes: " + file);
      adopted[file] = hash;
      // This exact read already authenticated the adopted bytes. Carry its
      // stable inode observation into the transaction, just like a fresh writer.
      // A mutation grants no shortcut; keep ordinary adoption/warm semantics.
      if (stats) {
        const after = await lstat(target, { bigint: true }).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (after?.isFile() && fileStamp(after) === stamp)
          stats[file] = { stamp, stable: stable && stableTimestamp(after) };
        else delete stats[file];
      }
    },
    { signal },
  );
  return adopted;
}

/** The page carries the exact mirror stylesheet, including Monaco styles.
 * Loaded document font faces remain in the page and are inherited by mirrors. */
export function nativeMinimapStyles(html) {
  const marker = /<script\b(?=[^>]*\bid=["']reading-live-css["'])[^>]*>([\s\S]*?)<\/script>/u.exec(html);
  const value = marker && JSON.parse(marker[1]);
  if (value?.encoding !== "gzip-base64" || typeof value.data !== "string")
    throw Error("Missing native reader stylesheet");
  return gunzipSync(Buffer.from(value.data, "base64"), { maxOutputLength: 64 * 1024 ** 2 }).toString("utf8");
}

/** The existing output transaction publishes immutable pixels before its
 * locator. It never rewrites an accepted body or its search generation. */
export async function publishNativeMinimap({
  page,
  pageFile,
  pageHash,
  html,
  outputRoot,
  stateFile,
  accepted,
  previousProduct,
  session,
  producer,
  signal,
  onProgress,
  fault,
  standalone = false,
  publication,
  waitForMemory,
  execution,
  warmWitnesses,
  prepareDelivery = prepareLiveMinimapDelivery,
  onCompletedCapture,
  completedStages,
  prepareOnly = false,
}) {
  signal?.throwIfAborted();
  if (digest(html) !== pageHash) throw Error("Page changed after formal build: " + page);
  const request = nativeMinimapRequest(html),
    production = nativeMinimapProducer(producer);
  if (!request || request.implementation !== production.algorithm)
    throw Error(
      "Native minimap implementation differs from accepted body; rebuild the document first: " + page,
    );
  const recipe = await nativePublicationRecipe(production);
  const transact = publication ?? ((operation) => operation(accepted));
  const witnesses = standalone ? undefined : warmWitnesses;
  const warm =
    prepareOnly && !standalone
      ? null
      : await transact(async (current) => {
          signal?.throwIfAborted();
          const prior = current ?? { root: { outputs: {} }, collections: {}, minimap: {} };
          const previous = prior.minimap?.[page],
            observedStats = forkReceiptStats(prior.stats ?? {}),
            beforeStats = statsRevision(observedStats);
          if (
            previous?.format === "native/1" &&
            previous.recipe === recipe &&
            previous.key === request.key &&
            previous.pageHash === pageHash
          ) {
            const entries = Object.entries(previous.outputs),
              valid = await outputsValidEach(outputRoot, entries, observedStats);
            const damaged = entries.filter((_, i) => !valid[i]);
            let repairable = true;
            for (const [, hash] of damaged)
              if (!(await session.store.has(hash))) {
                repairable = false;
                break;
              }
            if (repairable) {
              await production.assertCurrent();
              signal?.throwIfAborted();
              if (digest(await readFile(pageFile)) !== pageHash)
                throw Error("Page changed during minimap build: " + page);
              let next = { ...prior, stats: observedStats };
              const stages = previous.product?.completedStages ? null : await completedStages?.();
              if (stages)
                next = {
                  ...next,
                  minimap: {
                    ...prior.minimap,
                    [page]: { ...previous, product: { ...previous.product, completedStages: stages } },
                  },
                };
              if (damaged.length) {
                await commitOutputs({
                  root: outputRoot,
                  stateFile,
                  store: session.store,
                  previous: prior,
                  next,
                  updates: Object.fromEntries(damaged),
                  commitLast: damaged
                    .map(([file]) => file)
                    .filter((file) => file === nativeMinimapLoaderFile(request)),
                  liveOutputs: composeOutputManifests(
                    next.root.outputs,
                    ...Object.values(next.collections).map((c) => c.outputs),
                  ),
                  signal,
                  fault,
                });
                witnesses?.committed();
              } else if (stages || statsRevision(observedStats) !== beforeStats) {
                if (witnesses && !stages) witnesses.defer();
                else await writeReceipt(stateFile, next);
              }
              return { receipt: next, report: { page, reused: true, repaired: damaged.length } };
            }
          }
          return null;
        });
  if (warm) return warm;
  const css = nativeMinimapStyles(html);
  verifyNativeMinimapRequest(html, css, request);
  let body = html;
  if (standalone && !html.includes('data-native-minimap-product="' + request.key + '"')) {
    const at = html.lastIndexOf("</body>");
    if (at < 0) throw Error("Missing standalone page boundary");
    body = stampPageVersion(html.slice(0, at) + nativeMinimapLoader(request) + html.slice(at));
  }
  const start = performance.now();
  let result;
  for (;;) {
    signal?.throwIfAborted();
    try {
      result = await prepareDelivery({
        onCompletedCapture,
        html: body,
        css,
        session,
        producer,
        signal,
        onProgress,
        execution,
        nativeDemand: standalone ? undefined : request,
        previousProduct:
          previousProduct ??
          accepted?.minimap?.[page]?.product ??
          accepted?.minimapFragmentPreviousProducts?.[page]?.product,
        layouts: request.layouts,
        pageName: request.pageName,
        materializeResources: false,
      });
      break;
    } catch (error) {
      if (error.code !== "HOST_MEMORY_BUSY" || !waitForMemory || signal?.aborted) throw error;
      await waitForMemory(error);
    }
  }
  const stages = await completedStages?.();
  if (stages) result = { ...result, product: { ...result.product, completedStages: stages } };
  const preparedAt = performance.now();
  if (!standalone) {
    // Keep only immutable references after preparation. Browsers, HTML and the
    // product strings belong to the finishing worker, never the publication queue.
    const outputs = Object.fromEntries([...result.resourceReferences].sort(([a], [b]) => a.localeCompare(b))),
      pointer = nativeMinimapLoaderFile(request);
    outputs[pointer] = await session.store.put(nativeMinimapSidecar(request.key, result.preparedText));
    const record = Object.freeze({
      format: "native/1",
      key: request.key,
      recipe,
      producer: production.identity,
      pageHash,
      exactPage: request.exactPage,
      outputs: Object.freeze(outputs),
      product: result.product,
    });
    const token = Object.freeze({});
    nativePreparations.set(token, {
      page,
      pageFile,
      pageHash,
      pointer,
      record,
      producer,
      session,
      outputRoot,
      stateFile,
      start,
      preparedAt: performance.now(),
      report: {
        page,
        visualTimings: result.timings ?? null,
        producer: production.identity,
        profiles: result.profileCount,
        computed: result.computed,
        reused: result.reused,
        outputs: Object.keys(outputs).length,
      },
    });
    if (prepareOnly) return { prepared: token };
    const committed = await transact((latest) =>
      commitNativeMinimapBatch({
        prepared: [token],
        accepted: latest,
        outputRoot,
        stateFile,
        session,
        producer,
        signal,
        fault,
        warmWitnesses: witnesses,
      }),
    );
    return {
      receipt: committed.receipt,
      report: {
        ...committed.reports[0],
        timings: { ...committed.reports[0].timings, publicationMs: committed.batch.ms },
      },
    };
  }
  return transact(async (latest) => {
    const publicationStarted = performance.now();
    signal?.throwIfAborted();
    let prior = latest ?? { root: { outputs: {} }, collections: {}, minimap: {} };
    const pointer = nativeMinimapLoaderFile(request);
    const outputs = Object.fromEntries(result.resourceReferences);
    if (standalone) {
      // The command's explicit HTML input becomes owned only when it adds its
      // loader. The rollback reference is the actual declared input, never an
      // unrelated file in this directory.
      const name = path.basename(pageFile);
      if (!Object.hasOwn(prior.root.outputs, name))
        prior = {
          ...prior,
          root: { ...prior.root, outputs: { ...prior.root.outputs, [name]: await session.store.put(html) } },
        };
      outputs[name] = await session.store.put(body);
    }
    outputs[pointer] = await session.store.put(nativeMinimapSidecar(request.key, result.preparedText));
    await production.assertCurrent();
    signal?.throwIfAborted();
    if (digest(await readFile(pageFile)) !== pageHash)
      throw Error("Page changed during minimap build: " + page);
    const record = {
      format: "native/1",
      key: request.key,
      recipe,
      producer: production.identity,
      pageHash: standalone ? outputs[path.basename(pageFile)] : pageHash,
      exactPage: request.exactPage,
      outputs,
      product: result.product,
    };
    record.outputs = Object.freeze(outputs);
    const records = { ...prior.minimap, [page]: record };
    const { current, rootOutputs } = minimapOutputOwnership(
      prior,
      records,
      standalone ? path.basename(pageFile) : undefined,
    );
    const minimapFragmentPreviousProducts = { ...prior.minimapFragmentPreviousProducts };
    delete minimapFragmentPreviousProducts[page];
    const next = {
      ...prior,
      minimapFragmentPreviousProducts,
      root: withPublicationOutputsIdentity(
        {
          ...prior.root,
          outputs: rootOutputs,
          producerOutputs: { ...prior.root.producerOutputs, minimap: current },
        },
        prior.root,
      ),
      minimap: records,
    };
    next.generation = keyOf(prior.generation ?? null, "native-minimap", request.key, outputs);
    if (next.commandInputs)
      await pinTransactionCommandInputs({
        root: next.commandInputs.origin,
        directory: path.dirname(path.dirname(next.commandInputs.manifest)),
        receipt: { ...next.commandInputs, generation: next.generation },
      });
    const controls = await prepareDerivedCommandPublication({
      previous: prior,
      next,
      output: outputRoot,
      store: session.store,
      kind: "minimap",
      key: request.key,
    });
    const liveOutputs = composeOutputManifests(
      next.root.outputs,
      ...Object.values(next.collections).map((c) => c.outputs),
    );
    const deletions = diffOutputManifests(prior.root.outputs, next.root.outputs).removed.filter(
      (file) => !Object.hasOwn(liveOutputs, file),
    );
    const previousOutputs = composeOutputManifests(
      prior.root.outputs,
      ...Object.values(prior.collections).map((c) => c.outputs),
      controls.previousOutputs,
    );
    const adoptedStats = forkReceiptStats(prior.stats ?? {});
    const adopted = await existingNativeOutputs({
      root: outputRoot,
      outputs,
      previous: previousOutputs,
      pointer,
      stats: adoptedStats,
      signal,
    });
    const publicationPrior = Object.keys(adopted).length ? { ...prior, stats: adoptedStats } : prior;
    const updates = Object.fromEntries(
      Object.entries(outputs).filter(
        ([file, hash]) => previousOutputs[file] !== hash && adopted[file] !== hash,
      ),
    );
    await commitOutputs({
      root: outputRoot,
      stateFile,
      store: session.store,
      previous: publicationPrior,
      next,
      updates: { ...updates, ...controls.updates },
      deletions,
      previousOutputs: composeOutputManifests(previousOutputs, adopted),
      outputReceipt: !!next.commandInputs,
      liveOutputs,
      retiredOutputs: deletions,
      commitLast: [...(standalone ? [pointer, path.basename(pageFile)] : [pointer]), ...controls.commitLast],
      signal,
      fault,
    });
    witnesses?.committed();
    if (controls.receipt)
      await pinOutputCommandInputs({
        root: next.commandInputs.origin,
        directory: path.dirname(path.dirname(next.commandInputs.manifest)),
        receipt: controls.receipt,
      });
    return {
      receipt: next,
      report: {
        page,
        ms: performance.now() - start,
        timings: {
          prepareMs: preparedAt - start,
          publicationQueueMs: publicationStarted - preparedAt,
          publicationMs: performance.now() - publicationStarted,
        },
        visualTimings: result.timings ?? null,
        producer: production.identity,
        profiles: result.profileCount,
        computed: result.computed,
        reused: result.reused,
        outputs: Object.keys(outputs).length,
        adoptedExisting: Object.keys(adopted).length,
      },
    };
  });
}

/** Prepared pages share one ordinary output transaction. The caller holds the
 * output lock and shared CAS reader until this transaction and workers drain. */
export async function commitNativeMinimapBatch({
  prepared,
  accepted,
  outputRoot,
  stateFile,
  session,
  producer,
  signal,
  fault,
  warmWitnesses,
}) {
  const publicationStarted = performance.now(),
    production = nativeMinimapProducer(producer);
  signal?.throwIfAborted();
  const rows = prepared.map((token) => {
    const row = nativePreparations.get(token);
    if (
      !row ||
      row.producer !== producer ||
      row.session !== session ||
      row.outputRoot !== outputRoot ||
      row.stateFile !== stateFile
    )
      throw Error("Native publication requires its owned preparation");
    return row;
  });
  if (!rows.length) return { receipt: accepted, reports: [], batch: null };
  await production.assertCurrent();
  // The exclusive output lock spans preparation. Still authenticate each body
  // again immediately before the shared publication, as the per-page path did.
  await mapBoundedIO(
    rows,
    16,
    async (row) => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(row.pageFile, { signal })) hash.update(chunk);
      if (hash.digest("hex") !== row.pageHash) throw Error("Page changed during minimap build: " + row.page);
    },
    { signal },
  );
  const prior = accepted ?? { root: { outputs: {} }, collections: {}, minimap: {} },
    records = { ...prior.minimap };
  let generation = prior.generation ?? null;
  for (const row of rows) {
    records[row.page] = row.record;
    generation = keyOf(generation, "native-minimap", row.record.key, row.record.outputs);
  }
  const outputs = composeOutputManifests(...rows.map((row) => row.record.outputs));
  const { current, rootOutputs } = minimapOutputOwnership(prior, records);
  const minimapFragmentPreviousProducts = { ...prior.minimapFragmentPreviousProducts };
  for (const row of rows) delete minimapFragmentPreviousProducts[row.page];
  const next = {
    ...prior,
    minimapFragmentPreviousProducts,
    root: withPublicationOutputsIdentity(
      {
        ...prior.root,
        outputs: rootOutputs,
        producerOutputs: { ...prior.root.producerOutputs, minimap: current },
      },
      prior.root,
    ),
    minimap: records,
    generation,
  };
  const key =
    rows.length === 1
      ? rows[0].record.key
      : keyOf(
          "native-minimap-batch/1",
          rows.map((row) => [row.page, row.record.key, row.record.outputs]),
        );
  if (next.commandInputs)
    await pinTransactionCommandInputs({
      root: next.commandInputs.origin,
      directory: path.dirname(path.dirname(next.commandInputs.manifest)),
      receipt: { ...next.commandInputs, generation },
    });
  const controls = await prepareDerivedCommandPublication({
    previous: prior,
    next,
    output: outputRoot,
    store: session.store,
    kind: "minimap",
    key,
  });
  const liveOutputs = composeOutputManifests(
    next.root.outputs,
    ...Object.values(next.collections).map((c) => c.outputs),
  );
  const deletions = diffOutputManifests(prior.root.outputs, next.root.outputs).removed.filter(
    (file) => !Object.hasOwn(liveOutputs, file),
  );
  const previousOutputs = composeOutputManifests(
    prior.root.outputs,
    ...Object.values(prior.collections).map((c) => c.outputs),
    controls.previousOutputs,
  );
  const pointers = new Set(rows.map((row) => row.pointer));
  const adoptedStats = forkReceiptStats(prior.stats ?? {});
  const adopted = await existingNativeOutputs({
    root: outputRoot,
    outputs,
    previous: previousOutputs,
    pointers,
    stats: adoptedStats,
    signal,
  });
  const publicationPrior = Object.keys(adopted).length ? { ...prior, stats: adoptedStats } : prior;
  const updates = Object.fromEntries(
    Object.entries(outputs).filter(
      ([file, hash]) => previousOutputs[file] !== hash && adopted[file] !== hash,
    ),
  );
  await production.assertCurrent();
  signal?.throwIfAborted();
  const transactionTimings = {};
  await commitOutputs({
    root: outputRoot,
    stateFile,
    store: session.store,
    previous: publicationPrior,
    next,
    updates: { ...updates, ...controls.updates },
    deletions,
    previousOutputs: composeOutputManifests(previousOutputs, adopted),
    outputReceipt: !!next.commandInputs,
    liveOutputs,
    retiredOutputs: deletions,
    commitLast: [...pointers, ...controls.commitLast],
    signal,
    fault,
    onTiming: (phase, ms) => {
      transactionTimings[phase] = (transactionTimings[phase] ?? 0) + ms;
    },
  });
  warmWitnesses?.committed();
  if (controls.receipt)
    await pinOutputCommandInputs({
      root: next.commandInputs.origin,
      directory: path.dirname(path.dirname(next.commandInputs.manifest)),
      receipt: controls.receipt,
    });
  const finished = performance.now(),
    batch = {
      key,
      pages: rows.map((row) => row.page),
      ms: finished - publicationStarted,
      transactionTimings,
    };
  const reports = rows.map((row) => ({
    ...row.report,
    ms: finished - row.start,
    publicationBatch: key,
    timings: {
      prepareMs: row.preparedAt - row.start,
      publicationQueueMs: publicationStarted - row.preparedAt,
    },
    adoptedExisting: Object.keys(row.record.outputs).filter((file) => Object.hasOwn(adopted, file)).length,
  }));
  for (const token of prepared) nativePreparations.delete(token);
  return { receipt: next, reports, batch };
}
