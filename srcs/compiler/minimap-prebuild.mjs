#!/usr/bin/env node
import { minimapEnabled } from "./document/title/collection-checks.mjs";
import path from "node:path";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ensureChrome } from "../platform/browser.mjs";
import {
  minimapProducerRecipe,
  minimapPrebuiltProtocol,
} from "./minimap/delivery/minimap-prebuilt-recipe.mjs";
import { readFile, mkdir, stat } from "node:fs/promises";
import { projectConfig, projectRootPath as root } from "../scripts/project-config.mjs";
import { acquireMinimapBuildLock } from "./minimap/execution/minimap-build-lock.mjs";
import { CompilerSession, digest, keyOf, atomicWrite } from "./storage/store.mjs";
import {
  readReceipt,
  writeReceipt,
  commitOutputs,
  outputsValidEach,
  statsRevision,
} from "./output/transaction.mjs";
import { forkReceiptStats } from "./output/receipts/receipt-stats.mjs";
import { composeOutputManifests } from "./output/output-manifest.mjs";
import {
  builtMinimapPages,
  minimapLocator,
  prebuiltViewports,
  prepareMinimapSidecar,
  attachPrebuiltMinimap,
  prebuiltPresentations,
} from "./minimap/delivery/minimap-prebuilt.mjs";
import { stampPageVersion } from "../scripts/page/page-version.mjs";
import { inlineSharedReaderFonts } from "./renderer/assets/shared-resources.mjs";
import { prepareReadingProjectionInputs } from "./reader/reading-projection-inputs.mjs";
import { captureReadingPage } from "./reader/reading-render-page.mjs";
import { capturePageHtml } from "./reader/reading-capture-html.mjs";
import { encodeResidentPixels } from "./minimap/raster/minimap-pixel-codec.mjs";
import {
  publishNativeMinimap,
  reuseNativeMinimapPages,
  commitNativeMinimapBatch,
} from "./minimap/delivery/minimap-native-publication.mjs";
import { createMinimapPublicationQueue } from "./minimap/execution/minimap-publication-queue.mjs";
import { prepareNativeMinimapProducer } from "./minimap/browser/minimap-native-producer.mjs";
import { createMinimapExecution } from "./minimap/execution/minimap-execution.mjs";
import { createMinimapPagePool } from "./minimap/execution/minimap-page-pool.mjs";
import { pinTransactionCommandInputs } from "./command/inputs/command-output-input-pins.mjs";
import {
  beginOutputPreparation,
  openOutputPreparation,
  completedCaptureForBody,
} from "./output/completed-stage-retention.mjs";
import { withPublicationOutputsIdentity } from "./publication/delivery/publication-output-identity.mjs";
import { minimapOutputOwnership } from "./minimap/delivery/minimap-output-ownership.mjs";
import { diffOutputManifests } from "./output/manifest-delta.mjs";
import { acquireReader } from "./storage/cache/disk-lifecycle.mjs";
import { prepareNativeAreaKernel } from "../scripts/build-native-area.mjs";

const args = process.argv.slice(2),
  collections = [],
  documents = [],
  htmlFiles = [];
let probeHeight = false;
if (args.includes("--help")) {
  console.log(
    "minimap-prebuild.mjs [--collection id] [--document collection/file.md] [--html standalone.html] [--probe-height]",
  );
  process.exit(0);
}
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--collection" || args[i] === "--document" || args[i] === "--html") {
    const name = args[++i];
    if (!name || name.startsWith("--")) throw Error("missing minimap selector");
    (args[i - 1] === "--collection" ? collections : args[i - 1] === "--html" ? htmlFiles : documents).push(
      name,
    );
  } else if (args[i] === "--probe-height") probeHeight = true;
  else
    throw Error(
      "usage: minimap-prebuild.mjs [--collection id] [--document collection/file.md] [--html standalone.html] [--probe-height]",
    );
}
const standalone = htmlFiles.length > 0;
if (standalone && (collections.length || documents.length))
  throw Error("Standalone HTML selection cannot be combined with site selectors");
const defaultOutput = path.join(root, projectConfig.site.distRoot),
  output = path.resolve(process.env.AIRI_COMPILER_OUTPUT_ROOT ?? defaultOutput);
const cache = standalone
  ? path.join(root, projectConfig.site.buildCacheDir, "minimap-local")
  : path.join(root, projectConfig.site.buildCacheDir, "compiler", digest(output).slice(0, 16));
const stateFile = path.join(cache, "state.json");
const lifetime = new AbortController(),
  interrupt = () => lifetime.abort(new Error("Minimap prebuild interrupted"));
// Cancellation is idempotent, but cleanup can outlive a second terminal signal.
// Retain these handlers until the existing pool/browser/permit finally drains.
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
// The frozen wrapper owns this IPC lifetime. Even an unexpected owner exit
// must drain our browsers after process-group isolation, rather than orphan us.
const ownedIpc = process.env.AIRI_MINIMAP_OWNER_IPC === "1";
if (ownedIpc) {
  process.on("disconnect", interrupt);
  if (!process.connected) interrupt();
}
const lockOptions = {
  signal: lifetime.signal,
  log: (value) => console.log("[minimap] " + JSON.stringify(value)),
};
const release = await acquireMinimapBuildLock(
  standalone
    ? path.join(cache, "build.lock")
    : (process.env.AIRI_COMPILER_LOCK_PATH ??
        (output === defaultOutput
          ? path.join(root, projectConfig.site.buildCacheDir, "build.lock")
          : path.join(cache, "build.lock"))),
  lockOptions,
);
const outputLeases = [],
  pending = new Set();
let failure, releaseArtifacts;
const execution = createMinimapExecution({
  signal: lifetime.signal,
  onProgress: (value) => console.log("[minimap] " + JSON.stringify(value)),
});
const pagePool = createMinimapPagePool({ execution, signal: lifetime.signal });
const pageWorkers = Number(process.env.AIRI_MINIMAP_PAGES ?? execution.workers);
if (!Number.isSafeInteger(pageWorkers) || pageWorkers < 1) {
  await pagePool.close();
  await execution.close();
  await release();
  throw Error("AIRI_MINIMAP_PAGES must be a positive integer");
}
const drain = async () => {
  await Promise.all(pending);
  if (failure) throw failure;
  lifetime.signal.throwIfAborted();
};
try {
  if (standalone)
    for (const directory of [...new Set(htmlFiles.map((file) => path.dirname(path.resolve(file))))].sort())
      outputLeases.push(
        await acquireMinimapBuildLock(path.join(directory, ".minimap-build.lock"), lockOptions),
      );
  let receipt = await readReceipt(stateFile, { ownershipOnly: "derived" });
  if (!receipt && standalone) receipt = { root: { outputs: {} }, collections: {}, minimap: {} };
  if (!receipt) throw Error("No formal build receipt; run make build first");
  if (
    !standalone &&
    process.env.AIRI_COMMAND_INPUT_SNAPSHOT &&
    receipt.commandInputs?.snapshot !== process.env.AIRI_COMMAND_INPUT_SNAPSHOT
  )
    throw Error("Body changed before frozen minimap prebuild; retry make build ACTION=minimap");
  const artifactRoot = standalone
    ? cache
    : path.join(root, projectConfig.site.buildCacheDir, "compiler", "shared");
  await mkdir(artifactRoot, { recursive: true });
  releaseArtifacts = await acquireReader(artifactRoot, {
    purpose: "minimap-prebuild",
    signal: lifetime.signal,
  });
  const session = new CompilerSession(artifactRoot);
  const entries = standalone ? [] : builtMinimapPages(receipt, projectConfig.site.portal.intro?.output);
  // Preserve the original command-wide standalone input snapshot, without
  // retaining every HTML buffer before memory admission.
  const hashStandalone = async (file) => {
    file = path.resolve(file);
    const permit = await execution.acquirePage({
      sourceBytes: (await stat(file)).size,
      mayNeedBrowser: false,
    });
    try {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file, { signal: lifetime.signal })) hash.update(chunk);
      return [file, hash.digest("hex")];
    } finally {
      await permit.release();
    }
  };
  const pages = standalone
    ? await Promise.all(htmlFiles.map(hashStandalone))
    : entries.filter(
        ([name]) =>
          name.endsWith(".html") &&
          minimapEnabled(receipt.publication?.collections?.[path.posix.dirname(name)]) &&
          (!collections.length || collections.includes(path.posix.dirname(name))) &&
          (!documents.length || documents.includes(name.slice(0, -5) + ".md")),
      );

  for (const name of documents)
    if (!entries.some(([page]) => page.slice(0, -5) + ".md" === name))
      throw Error("Unknown built document: " + name);
  if (!pages.length) {
    console.log("[minimap] no selected pages require pre-generation");
  }
  // Start likely misses before validation-only work, with large sources first.
  // A giant page admitted late may receive only one lane and serialize its
  // profiles after most of the corpus finishes. The publisher still checks
  // every hit; this hint grants no reuse. An all-warm command keeps its order
  // and needs no additional filesystem observations.
  if (!standalone) {
    const weights = new Map();
    for (const [page, hash] of pages)
      if (receipt.minimap?.[page]?.pageHash !== hash)
        weights.set(page, (await stat(path.join(output, page))).size);
    if (weights.size)
      pages.sort(
        ([a], [b]) =>
          Number(weights.has(b)) - Number(weights.has(a)) || (weights.get(b) ?? 0) - (weights.get(a) ?? 0),
      );
  }
  const prepareNativeProducer = async () => {
    const loaded = await prepareNativeAreaKernel({
      signal: lifetime.signal,
      onUnavailable: (error) => console.warn("[native-area] portable arithmetic: " + error.message),
    });
    report.nativeAreaPreparation = { loadedInCommand: loaded };
    console.log("[native-area] " + JSON.stringify(report.nativeAreaPreparation));
    return prepareNativeMinimapProducer({ session });
  };
  const reportStarted = performance.now();
  const report = {
    startedAt: new Date().toISOString(),
    pages: [],
    output,
    commandInputs: receipt.commandInputs ?? null,
    viewports: prebuiltViewports(),
    scheduling: { pageWorkers },
  };
  console.log(
    "[minimap] document concurrency " + pageWorkers + "; host memory admission remains authoritative",
  );
  const directoryReceipts = new Map();
  let producer, nativeProducer;
  let reusedPages = new Set();
  if (
    !standalone &&
    pages.some(
      ([page, pageHash]) =>
        receipt.minimap?.[page]?.format === "native/1" && receipt.minimap[page].pageHash === pageHash,
    )
  ) {
    if (probeHeight)
      throw Error(
        "Native minimap requires exact declared viewport profiles; height probes cannot grant arbitrary-height reuse",
      );
    nativeProducer = await prepareNativeProducer();
    const warm = await reuseNativeMinimapPages({
      pages,
      accepted: receipt,
      producer: nativeProducer,
      session,
      outputRoot: output,
      stateFile,
      signal: lifetime.signal,
      completedStages: async (page, pageHash) => {
        if (!receipt.commandInputs) return null;
        const owner = await completedCaptureForBody({
          root: receipt.commandInputs.origin,
          output,
          store: session.store,
          page,
          pageHash,
          signal: lifetime.signal,
        });
        return owner?.completedStages() ?? null;
      },
    });
    receipt = warm.receipt;
    reusedPages = warm.pages;
    report.pages.push(...warm.reports);
    console.log("[minimap] reused " + reusedPages.size + " native pages after shared output validation");
  }
  const publication = createMinimapPublicationQueue({
    signal: lifetime.signal,
    read: async (file) => (standalone ? (directoryReceipts.get(file) ?? (await readReceipt(file))) : receipt),
    write: async (file, value) => {
      if (standalone) directoryReceipts.set(file, value);
      else receipt = value;
    },
  });
  const preparedPages = new Map();
  let preparation;
  const retainedBody = async (page, pageHash) => {
    if (standalone || !receipt.commandInputs) return null;
    preparation ??= (async () => {
      const options = {
        store: session.store,
        inputs: receipt.commandInputs,
        sharedOutputs: receipt.root.outputs,
        signal: lifetime.signal,
        pages: pages.map(([page]) => page),
      };
      return (
        (await openOutputPreparation(options)) ??
        beginOutputPreparation({
          ...options,
          request: {
            kind: "minimap-prebuild",
            generation: receipt.generation,
            pages: [...options.pages].sort(),
          },
        })
      );
    })();
    const owner = await preparation;
    if (!owner) return null;
    const existing = await completedCaptureForBody({
      root: receipt.commandInputs.origin,
      output,
      store: session.store,
      page,
      pageHash,
      signal: lifetime.signal,
    });
    if (existing) return existing;
    const collection = receipt.collections[path.posix.dirname(page)],
      document = collection?.docs?.[path.posix.basename(page, ".html")];
    return owner.body(page, pageHash, document?.outputs ?? receipt.root.outputs, [
      collection?.symbolRootOutputs ?? {},
      document?.navigationExtras?.outputs ?? {},
    ]);
  };
  const flushPrepared = async () => {
    if (!preparedPages.size) return;
    // Completion order does not enter record insertion, generation or barriers.
    const prepared = pages.flatMap(([page]) => (preparedPages.has(page) ? [preparedPages.get(page)] : []));
    const result = await publication(stateFile, (accepted) =>
      commitNativeMinimapBatch({
        prepared,
        accepted,
        outputRoot: output,
        stateFile,
        session,
        producer: nativeProducer,
        signal: lifetime.signal,
      }),
    );
    preparedPages.clear();
    (report.nativePublicationBatches ??= []).push(result.batch);
    report.pages.push(...result.reports);
    console.log("[minimap] published native batch " + JSON.stringify(result.batch));
    for (const row of result.reports) console.log("[minimap] complete " + JSON.stringify(row));
  };
  for (const [page, pageHash] of pages) {
    lifetime.signal.throwIfAborted();
    if (reusedPages.has(page)) continue;
    const pageFile = standalone ? page : path.join(output, page);
    const info = await stat(pageFile),
      pagePermit = await execution.acquirePage({ sourceBytes: info.size });
    let transferred = false;
    try {
      let html = await readFile(pageFile, "utf8");
      await pagePermit.resize(Buffer.byteLength(html));
      let locator = minimapLocator(html);
      if (!locator && !standalone) continue;
      console.log("[minimap] locating " + page);
      const transactionFile = standalone
        ? path.join(cache, "directories", digest(path.dirname(pageFile)), "state.json")
        : stateFile;
      if (locator?.format === "native/1") {
        if (probeHeight)
          throw Error(
            "Native minimap requires exact declared viewport profiles; height probes cannot grant arbitrary-height reuse",
          );
        nativeProducer ??= await prepareNativeProducer();
        const nativeAccepted = standalone
          ? (directoryReceipts.get(transactionFile) ?? (await readReceipt(transactionFile)))
          : receipt;
        const completedBody = await retainedBody(page, pageHash);
        let job,
          waits = 0;
        job = publishNativeMinimap({
          page,
          pageFile,
          pageHash,
          html,
          outputRoot: standalone ? path.dirname(pageFile) : output,
          stateFile: transactionFile,
          session,
          standalone,
          producer: nativeProducer,
          signal: lifetime.signal,
          previousProduct:
            nativeAccepted?.minimap?.[page]?.product ??
            nativeAccepted?.minimapFragmentPreviousProducts?.[page]?.product,
          execution,
          prepareDelivery: pagePool.prepare,
          onCompletedCapture: completedBody?.completedCapture,
          completedStages: completedBody?.completedStages,
          prepareOnly: !standalone,
          publication: (operation) => publication(transactionFile, operation),
          onProgress: (value) => console.log("[minimap] " + page + " " + JSON.stringify(value)),
          waitForMemory:
            pageWorkers === 1
              ? undefined
              : async () => {
                  if (waits++ % 60 === 0) console.log("[minimap] waiting for host memory " + page);
                  await delay(1000, undefined, { signal: lifetime.signal });
                },
        })
          .then((result) => {
            if (result.prepared) {
              preparedPages.set(page, result.prepared);
              console.log("[minimap] prepared " + page);
            } else {
              report.pages.push(result.report);
              console.log("[minimap] complete " + JSON.stringify(result.report));
            }
          })
          .finally(() => pagePermit.release())
          .catch((error) => {
            failure ??= error;
            lifetime.abort(error);
          })
          .finally(() => pending.delete(job));
        transferred = true;
        pending.add(job);
        if (pending.size >= pageWorkers) {
          await Promise.race(pending);
          if (failure) throw failure;
        }
        continue;
      }
      // The native publisher authenticates the same HTML itself.
      if (digest(Buffer.from(html)) !== pageHash) throw Error("Page changed after formal build: " + page);
      // Legacy transactions remain serial and cannot race native publication.
      await drain();
      await flushPrepared();
      const accepted = standalone
        ? (directoryReceipts.get(transactionFile) ?? (await readReceipt(transactionFile)))
        : receipt;
      const previous = accepted?.minimap?.[page];
      producer ??= await minimapProducerRecipe(await ensureChrome(), accepted?.minimapInputs);
      const started = performance.now(),
        resources = new Map();
      let payloadBytes = 0;
      const remember = async (bytes, hash) => {
        const name = "reading-map/" + hash + ".bin";
        if (!resources.has(name)) payloadBytes += bytes.length;
        resources.set(name, hash);
      };
      const visualHtml = capturePageHtml(html);
      const links = [...html.matchAll(/<link\b[^>]*href="([^"]*\.css)"[^>]*>/gu)];
      let css = "";
      for (const link of links) {
        const hash = /([a-f0-9]{64})\.css/u.exec(link[1])?.[1];
        const bytes = hash ? await session.store.get(hash) : null;
        if (bytes) css += "\n" + (await inlineSharedReaderFonts(session.store, bytes.toString("utf8")));
      }
      // Inline exports have the same capture inputs as ordinary site pages.
      const inlineStyles = [...visualHtml.matchAll(/(<style\b[^>]*>)([\s\S]*?)<\/style>/gu)];
      css +=
        "\n" +
        inlineStyles
          .filter((m) => standalone || /\bdata-airi-monaco=/u.test(m[1]))
          .map((m) => m[2])
          .join("\n");
      if (!css.trim()) throw Error("Missing delivered reader stylesheet: " + page);
      if (standalone) {
        const located = await attachPrebuiltMinimap({ html, css, session });
        html = stampPageVersion(located.html);
        locator = minimapLocator(html);
        for (const [name, bytes] of located.resources) {
          resources.set(name, await session.store.put(bytes));
          payloadBytes += bytes.length;
        }
      }
      if (!locator) throw Error("Standalone page has no reading-map manifest: " + page);
      if (!standalone) {
        const current = await attachPrebuiltMinimap({ html, css, session });
        if (minimapLocator(current.html)?.key !== locator.key)
          throw Error("Minimap capture inputs changed; rebuild the document first: " + page);
      }
      const observedStats = forkReceiptStats(accepted?.stats ?? {}),
        beforeStats = statsRevision(observedStats);
      if (
        previous?.recipe === producer.key &&
        previous?.key === locator.key &&
        (!probeHeight || previous.probed) &&
        previous.pageHash === pageHash
      ) {
        const outputRoot = standalone ? path.dirname(pageFile) : output,
          entries = Object.entries(previous.outputs);
        const valid = await outputsValidEach(outputRoot, entries, observedStats);
        const damaged = entries.filter((_, index) => !valid[index]);
        let repairable = true;
        for (const [, hash] of damaged)
          if (!(await session.store.get(hash))) {
            repairable = false;
            break;
          }
        if (repairable) {
          const refreshed = { ...accepted, stats: observedStats };
          if (damaged.length) {
            const updates = Object.fromEntries(damaged);
            const commitLast = damaged
              .map(([name]) => name)
              .filter(
                (name) =>
                  name.endsWith("/" + locator.key + ".json") || name.endsWith("/" + locator.key + ".js"),
              );
            await commitOutputs({
              root: outputRoot,
              stateFile: transactionFile,
              store: session.store,
              previous: accepted,
              next: refreshed,
              updates,
              commitLast,
              liveOutputs: composeOutputManifests(
                accepted.root.outputs,
                ...Object.values(accepted.collections).map((c) => c.outputs),
              ),
            });
          } else if (statsRevision(observedStats) !== beforeStats) {
            await writeReceipt(transactionFile, refreshed);
          }
          if (standalone) directoryReceipts.set(transactionFile, refreshed);
          else receipt = refreshed;
          console.log(
            "[minimap] reused " + page + (damaged.length ? " (repaired " + damaged.length + " outputs)" : ""),
          );
          report.pages.push({ page, reused: true, repaired: damaged.length });
          continue;
        }
      }
      const native = await prepareReadingProjectionInputs({
        html: capturePageHtml(html),
        css,
        session,
        externalizeInline: true,
      });
      const presentations = prebuiltPresentations(native.html);
      const jobs = prebuiltViewports().flatMap((viewport) =>
        minimapPrebuiltProtocol.themes.flatMap((theme) =>
          presentations.map((globalSearch) => ({ viewport, theme, globalSearch })),
        ),
      );
      const profiles = new Array(jobs.length);
      const requested = Number(process.env.AIRI_MINIMAP_WORKERS ?? jobs.length);
      if (!Number.isSafeInteger(requested) || requested < 1)
        throw Error("AIRI_MINIMAP_WORKERS must be a positive integer");
      const workers = Math.min(requested, jobs.length, execution.workers);
      let nextJob = 0;
      const lanes = Array.from({ length: workers }, async () => {
        const permit = await execution.acquireLane({
          sourceBytes: Buffer.byteLength(native.html),
          owner: native,
          signal: lifetime.signal,
        });
        try {
          for (;;) {
            const index = nextJob++;
            if (index >= jobs.length) return;
            lifetime.signal.throwIfAborted();
            const { viewport, theme, globalSearch } = jobs[index];
            const key = [viewport.width, viewport.height, viewport.dpr, theme, globalSearch].join("/");
            console.log("[minimap] " + page + " " + key);
            const checkpointFile = path.join(
              cache,
              "minimap-checkpoints",
              locator.key + "-" + producer.key + "-" + digest(key) + ".json",
            );
            let checkpoint = await readFile(checkpointFile, "utf8")
              .then(JSON.parse)
              .catch((error) => {
                if (error.code !== "ENOENT") throw error;
                return undefined;
              });
            const options = {
              html: native.html,
              css,
              session,
              executablePath: producer.executable,
              browserDigest: producer.browser,
              signal: lifetime.signal,
              viewportWidth: viewport.width,
              viewportHeight: viewport.height,
              dpr: viewport.dpr,
              theme,
              presentation: { globalSearch },
              ...minimapPrebuiltProtocol.capture,
              resumeCheckpoint: checkpoint,
              onCheckpoint: (value) => atomicWrite(checkpointFile, JSON.stringify(value)),
              onProgress: (value) =>
                console.log(
                  "[minimap] " +
                    page +
                    " " +
                    key +
                    " " +
                    (value.phase ?? "pixels") +
                    " " +
                    Math.round(value.from) +
                    " / " +
                    Math.round(value.total),
                ),
            };
            let captured;
            try {
              captured = await captureReadingPage(options);
            } catch (error) {
              if (!checkpoint || !/checkpoint/i.test(error.message)) throw error;
              captured = await captureReadingPage({ ...options, resumeCheckpoint: undefined });
            }
            const encoded = await encodeResidentPixels({ capture: captured, session, emit: remember });
            const { identity, executables, ...profile } = encoded;
            profile.capture = {
              browser: identity.browser,
              program: keyOf(identity),
              paintAudit: captured.paintAudit,
            };
            profile.key = key;
            if (probeHeight && theme === "dark" && globalSearch === presentations[0]) {
              const alternate = await captureReadingPage({
                ...options,
                geometryOnly: true,
                resumeCheckpoint: undefined,
                viewportHeight: viewport.height + minimapPrebuiltProtocol.heightProbeDelta,
                onCheckpoint: undefined,
                onProgress: () => {},
              });
              const sorted = (rows) =>
                [...(rows ?? [])].sort(([a], [b]) => String(a).localeCompare(String(b)));
              const geometry = (value) => [
                value.total,
                sorted(value.anchors),
                sorted(value.shards),
                sorted(value.headings),
                sorted(value.residents),
              ];
              profile.profile.verifiedViewportHeights =
                JSON.stringify(geometry(captured)) === JSON.stringify(geometry(alternate))
                  ? [viewport.height, viewport.height + minimapPrebuiltProtocol.heightProbeDelta]
                  : [viewport.height];
              console.log(
                "[minimap] verified heights " +
                  page +
                  " " +
                  viewport.width +
                  ": " +
                  profile.profile.verifiedViewportHeights.join(","),
              );
            }
            profiles[index] = profile;
          }
        } finally {
          await permit.release();
        }
      });
      for (const lane of lanes) void lane.catch((error) => lifetime.abort(error));
      const settled = await Promise.allSettled(lanes),
        failed = settled.find((row) => row.status === "rejected");
      if (failed) throw lifetime.signal.reason ?? failed.reason;
      const local = await prepareMinimapSidecar({ session, key: locator.key, profiles, resources });
      const outputRoot = standalone ? path.dirname(pageFile) : output;
      const outputs = standalone
        ? { ...local, [path.basename(pageFile)]: await session.store.put(html) }
        : Object.fromEntries(
            Object.entries(local).map(([name, hash]) => [
              path.posix.join(path.posix.dirname(page), name),
              hash,
            ]),
          );
      if (digest(await readFile(pageFile)) !== pageHash)
        throw Error("Page changed during minimap build: " + page);
      let prior = accepted ?? { root: { outputs: {} }, collections: {}, minimap: {} };
      // A standalone export is the explicit input to this command. Adopt only its
      // bytes and identical, declared resources; unrelated directory files stay unowned.
      if (standalone) {
        const adopted = { ...prior.root.outputs };
        if (!Object.hasOwn(adopted, path.basename(pageFile)))
          adopted[path.basename(pageFile)] = await session.store.put(await readFile(pageFile));
        for (const [name, hash] of Object.entries(outputs))
          if (!Object.hasOwn(adopted, name)) {
            const bytes = await readFile(path.join(outputRoot, name)).catch((error) => {
              if (error.code !== "ENOENT") throw error;
              return null;
            });
            if (bytes) {
              if (digest(bytes) !== hash) throw Error("Standalone resource collision: " + name);
              adopted[name] = await session.store.put(bytes);
            }
          }
        prior = { ...prior, root: { ...prior.root, outputs: adopted } };
      }
      const records = {
        ...prior.minimap,
        [page]: {
          key: locator.key,
          recipe: producer.key,
          pageHash: standalone ? outputs[path.basename(pageFile)] : pageHash,
          probed: probeHeight,
          outputs: Object.freeze(outputs),
        },
      };
      const { current, rootOutputs } = minimapOutputOwnership(
        prior,
        records,
        standalone ? path.basename(pageFile) : undefined,
      );
      const next = {
        ...prior,
        root: withPublicationOutputsIdentity(
          {
            ...prior.root,
            outputs: rootOutputs,
            producerOutputs: { ...prior.root.producerOutputs, minimap: current },
          },
          prior.root,
        ),
        minimap: records,
        minimapInputs: producer.inputs,
      };
      next.generation = keyOf(prior.generation ?? null, "minimap-prebuilt", locator.key, outputs);
      if (next.commandInputs)
        await pinTransactionCommandInputs({
          root: next.commandInputs.origin,
          directory: path.dirname(path.dirname(next.commandInputs.manifest)),
          receipt: { ...next.commandInputs, generation: next.generation },
        });
      const liveOutputs = composeOutputManifests(
        next.root.outputs,
        ...Object.values(next.collections).map((c) => c.outputs),
      );
      const deletions = diffOutputManifests(prior.root.outputs, next.root.outputs).removed.filter(
        (name) => !Object.hasOwn(liveOutputs, name),
      );
      const previousOutputs = composeOutputManifests(
        prior.root.outputs,
        ...Object.values(prior.collections).map((c) => c.outputs),
      );
      const updates = Object.fromEntries(
        Object.entries(outputs).filter(([name, hash]) => previousOutputs[name] !== hash),
      );
      const commitLast = ["js", "json"].map((extension) =>
        path.posix.join(
          standalone ? "." : path.posix.dirname(page),
          "reading-map",
          locator.key + "." + extension,
        ),
      );
      await commitOutputs({
        root: outputRoot,
        stateFile: transactionFile,
        store: session.store,
        previous: prior,
        next,
        updates,
        deletions,
        liveOutputs,
        retiredOutputs: deletions,
        commitLast,
      });
      if (standalone) directoryReceipts.set(transactionFile, next);
      else receipt = next;
      const row = {
        page,
        ms: performance.now() - started,
        profiles: profiles.length,
        payloadBytes,
        outputs: Object.keys(outputs).length,
      };
      report.pages.push(row);
      console.log("[minimap] complete " + JSON.stringify(row));
    } finally {
      if (!transferred) await pagePermit.release();
    }
  }
  await drain();
  await flushPrepared();
  const order = new Map(pages.map(([page], index) => [page, index]));
  report.pages.sort((a, b) => order.get(a.page) - order.get(b.page));
  report.finishedAt = new Date().toISOString();
  report.elapsedMs = performance.now() - reportStarted;
  await mkdir(path.join(cache, "reports"), { recursive: true });
  await atomicWrite(path.join(cache, "reports", "minimap-prebuilt.json"), JSON.stringify(report, null, 2));
  console.log("[minimap] " + report.pages.length + " pages ready");
} catch (error) {
  lifetime.abort(error);
  throw error;
} finally {
  await Promise.allSettled(pending);
  try {
    try {
      await pagePool.close();
    } finally {
      try {
        await execution.close();
      } finally {
        await releaseArtifacts?.();
      }
    }
  } finally {
    try {
      for (const lease of outputLeases.reverse()) await lease();
    } finally {
      try {
        await release();
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
        if (ownedIpc) {
          process.removeListener("disconnect", interrupt);
          if (process.connected) process.disconnect();
        }
      }
    }
  }
}
