import { documentDirectory } from "../../../scripts/project-location.mjs";
import { captureSourceTask } from "../../execution/workers/capture-task-scheduler.mjs";
import { sourceMetadataForBuild } from "../../authoring/build-source-metadata.mjs";
import { completedSourceExcerptAudit } from "./source-evidence-facts.mjs";
import { WorkBudget } from "../../execution/work-budget.mjs";
import { runWorkerTask } from "../../execution/workers/run-worker-task.mjs";
import { deserializeError } from "../../execution/diagnostics.mjs";
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { createSourceSession } from "../metadata/source-metadata-files.mjs";
import { sourceProofProjectEpoch } from "./source-proof-project-epoch.mjs";
import {
  sourceMetadataPath,
  parseSourceMetadata,
  authenticateSourceProofMetadata,
} from "../metadata/source-metadata.mjs";
import { localTreeDigest } from "../../symbols/symbols-snapshot.mjs";
import { safetyFailure } from "../../authoring/comments/gate-policy.mjs";
import { observeFileStamp as observeProof } from "../../storage/dependencies/file-stamp.mjs";
import {
  authoredAuditKey,
  assertAuthoredAudit,
  exactAuthoredAudit,
} from "../../authoring/document-quality.mjs";
import {
  unchangedAuthoredCodeForParagraph,
  matchesSourceParagraphWitness,
  relocateSourceParagraphProof,
  relocateSourceParagraphLine,
} from "../../article/regions/authored-paragraph-reuse.mjs";
import { reusableSourceVerificationInput } from "./source-verification-input.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import {
  readSourceProofRecord,
  writeSourceProof,
  createSourceProofReadSession,
  readSourceProofMetadata,
} from "./source-proof-storage.mjs";

// Authenticated successful proof bytes, not a replacement for project/phase
// observation. Every hit rechecks the exact inode and nanosecond timestamps.
// Retain encoded bytes so callers always receive a fresh, mutable JSON value.
const residentProofs = new Map();
let residentBytes = 0;

// Unavailable Git objects, tools or incomplete excerpt verification describe
// this attempt, not durable source evidence. Keep returning those diagnostics
// to the caller's existing admission policy, but retry after resource recovery.
const reusableSourceProof = (sources) =>
  Boolean(sources) &&
  !(sources.diagnostics ?? []).some((issue) => issue.reason !== "orphan-reference") &&
  !(sources.excerptAudit?.sourceProofUnverified ?? []).length &&
  !(sources.excerptAudit?.sourceCommentFailures ?? []).length;

const dropProof = (file) => {
  const known = residentProofs.get(file);
  if (known) {
    residentBytes -= known.bytes;
    residentProofs.delete(file);
  }
};
async function readProof(file, key, options = {}) {
  const decode = (record) =>
    record.abi === "source-proof-storage/1" && options.reader
      ? options.reader.read(file, key, record)
      : readSourceProofRecord(file, key, record, options);
  const before = observeProof(file),
    known = residentProofs.get(file);
  if (known && before?.stable && known.stamp === before.stamp && known.key === key) {
    residentProofs.delete(file);
    residentProofs.set(file, known);
    const record = JSON.parse(known.text);
    return ["source-proof-storage/1", "source-proof-storage/2"].includes(record.abi)
      ? decode(record)
      : record.sources;
  }
  dropProof(file);
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let cached;
  try {
    cached = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (["source-proof-storage/1", "source-proof-storage/2"].includes(cached?.abi)) {
    try {
      return await decode(cached);
    } catch (error) {
      if (error.code === "EACCES") throw error;
      return null;
    }
  }
  if (cached?.key !== key || !cached.sources || cached.checksum !== keyOf(cached.sources)) return null;
  const after = observeProof(file),
    bytes = Buffer.byteLength(text);
  if (before?.stable && after?.stable && before.stamp === after.stamp && bytes <= 64 * 2 ** 20) {
    residentProofs.set(file, { stamp: after.stamp, key, text, bytes });
    residentBytes += bytes;
    while (residentProofs.size > 512 || residentBytes > 64 * 2 ** 20)
      dropProof(residentProofs.keys().next().value);
  }
  return cached.sources;
}

const WORKER = new URL("../../source-document-worker.mjs", import.meta.url);
const AUTHOR_WORKER = new URL("../../authoring/comments/authored-code-worker.mjs", import.meta.url);
const OUTLINE_WORKER = new URL(
  "../../navigation/records/reader-navigation-outline-worker.mjs",
  import.meta.url,
);
const MINIMUM_BYTES = 512 * 2 ** 20;
// A cache-only lookup uses the ordinary record/CAS reader. A miss must not
// publish a placeholder under the old producer's key.
async function existingMemo(session, type, version, parameters, dependencies, options) {
  const missing = Error("outline memo is unavailable");
  try {
    return (
      await session.node(
        type,
        version,
        parameters,
        dependencies,
        () => {
          throw missing;
        },
        options,
      )
    ).value;
  } catch (error) {
    if (error === missing) return null;
    throw error;
  }
}
const fields = (value, names) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((name) => names.includes(name));
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
// This host optimization proves line/column and section declarations, never
// relocated offsets or arbitrary new producer fields. Unknown contracts keep
// the complete current producers, without changing their ordinary admission.
const point = (value) =>
  Array.isArray(value) && value.length === 4 && value.every((item) => Number.isSafeInteger(item) && item > 0);
const sourceParagraphPositions = (input) =>
  input?.version === 1 &&
  Array.isArray(input.positions) &&
  input.positions.length === 2 &&
  Array.isArray(input.positions[0]) &&
  Array.isArray(input.positions[1]) &&
  input.positions[0].every(
    (pair) =>
      Array.isArray(pair) && pair.length === 2 && point(pair[0]) && (pair[1] === null || point(pair[1])),
  ) &&
  input.positions[1].every(point);
const readerParagraphOutline = (value) =>
  fields(value, ["title", "sections"]) &&
  typeof value.title === "string" &&
  Array.isArray(value.sections) &&
  value.sections.every(
    (row) =>
      fields(row, ["id", "depth", "parent", "part", "title", "presentation", "files"]) &&
      typeof row.id === "string" &&
      Number.isInteger(row.depth) &&
      row.depth >= 1 &&
      row.depth <= 6 &&
      (row.parent === null || typeof row.parent === "string") &&
      typeof row.part === "string" &&
      typeof row.title === "string" &&
      strings(row.files) &&
      fields(row.presentation, [
        "number",
        "topic",
        "summary",
        "primarySymbol",
        "secondarySymbols",
        "files",
      ]) &&
      Object.entries(row.presentation).every(([name, item]) =>
        ["secondarySymbols", "files"].includes(name)
          ? strings(item)
          : typeof item === "string" || (name === "summary" && item === null),
      ),
  );
const portalOutlineRows = (rows) =>
  Array.isArray(rows) &&
  rows.every(
    (row) =>
      fields(row, ["depth", "label", "line"]) &&
      Number.isInteger(row.depth) &&
      row.depth >= 1 &&
      row.depth <= 6 &&
      typeof row.label === "string" &&
      Number.isInteger(row.line) &&
      row.line > 0,
  );

/** Only an admitted host paragraph witness can reach this projection reuse.
 * Reuse the ordinary exact recipe/source memo, then issue the same ephemeral
 * owner/phase handoff as a source worker. Nothing is added to durable proof. */
async function paragraphNavigationHandoff(
  input,
  previousDigest,
  { owner, phase, cacheRoot, signal, witness, expected },
) {
  const requested = input.navigationOutline;
  if (
    !phase ||
    requested?.owner !== owner ||
    !cacheRoot ||
    requested.entry !==
      new URL("../../navigation/records/reader-navigation-outline.mjs", import.meta.url).href
  )
    return null;
  const documentIdentity = path.relative(input.root, input.document).split(path.sep).join("/");
  const metadataHash = input.metadataAbsent ? null : input.metadataHash;
  const session = new CompilerSession(cacheRoot);
  signal?.throwIfAborted();
  const projection = await existingMemo(
    session,
    "reader-navigation-outline",
    2,
    { algorithm: requested.recipe, documentIdentity, reviewVersion: requested.reviewVersion },
    [previousDigest, metadataHash],
    { signal },
  );
  if (!readerParagraphOutline(projection)) return null;
  if (requested.portalOutlineKey) {
    const outline = await existingMemo(
      session,
      "portal-document-outline",
      1,
      { hash: previousDigest },
      [requested.portalOutlineKey],
      { signal, verify: portalOutlineRows },
    );
    // Keep the worker's one-tree reader+portal fallback if either old memo is
    // absent. A reader handoff alone would leave the portal parsing serially.
    if (!outline) return null;
    const relocated = outline.map((row) => ({
      ...row,
      line: relocateSourceParagraphLine(witness, row.line, expected),
    }));
    if (!portalOutlineRows(relocated)) return null;
    await session.node(
      "portal-document-outline",
      1,
      { hash: input.markdownHash },
      [requested.portalOutlineKey],
      () => relocated,
      { signal, verify: portalOutlineRows },
    );
  }
  signal?.throwIfAborted();
  return {
    entry: requested.entry,
    recipe: requested.recipe,
    reviewVersion: requested.reviewVersion,
    documentIdentity,
    markdownHash: input.markdownHash,
    metadataHash,
    owner,
    phase,
    root: input.root,
    sourcePath: input.document,
    projection,
  };
}
async function joinAudit(job, signal) {
  signal?.throwIfAborted();
  job.owner.start();
  let stop;
  try {
    return await Promise.race([
      job.completion,
      new Promise((_, reject) => {
        stop = () => reject(signal.reason);
        signal?.addEventListener("abort", stop, { once: true });
      }),
    ]);
  } finally {
    if (stop) signal?.removeEventListener("abort", stop);
  }
}
// Wait for retained queue capacity, not for an arbitrary whole audit batch.
// A blocker may belong to another pool through the existing inflight registry.
async function waitForAuditCapacity(jobs, signal) {
  signal?.throwIfAborted();
  for (const job of jobs) job.owner.start();
  let stop;
  try {
    await Promise.race([
      ...jobs.map((job) => job.completion.catch(() => {})),
      new Promise((_, reject) => {
        stop = () => reject(signal.reason);
        signal?.addEventListener("abort", stop, { once: true });
      }),
    ]);
  } finally {
    if (stop) signal?.removeEventListener("abort", stop);
  }
  signal?.throwIfAborted();
}
async function physicalCacheDirectory(directory) {
  directory = path.resolve(directory);
  try {
    return await realpath(directory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return path.join(await physicalCacheDirectory(path.dirname(directory)), path.basename(directory));
  }
}

/** One shared admission budget across collections. Phases never share proof:
 * commit checks fresh snapshotted inputs even when capture already succeeded. */
export class SourceVerificationPool {
  constructor(
    plan,
    {
      signal,
      run = runWorkerTask,
      admittedSyntax,
      proofCache,
      deferred,
      admit,
      foregroundAuthor = false,
      authorHostMemoryOwned = false,
      onActivity,
    } = {},
  ) {
    this.plan = plan;
    this.signal = signal;
    this.run = run;
    this.admittedSyntax = admittedSyntax;
    this.proofCache = proofCache ? { ...proofCache } : undefined;
    this.admit = admit;
    this.onActivity = onActivity;
    this.foregroundAuthor = foregroundAuthor;
    this.authorHostMemoryOwned = authorHostMemoryOwned;
    this.budget = new WorkBudget(plan);
    this.metrics = {};
    this.deferred = deferred;
    this.pending = new Map();
    this.pendingBytes = 0;
    this.backgroundAbort = new AbortController();
    this.backgroundSignal = signal
      ? AbortSignal.any([signal, this.backgroundAbort.signal])
      : this.backgroundAbort.signal;
    this.deferredMetrics = {
      queued: 0,
      coalesced: 0,
      dropped: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      active: 0,
      pending: 0,
      bytes: 0,
      peakBytes: 0,
    };
    if (deferred?.runtimeMetrics) this.deferredMetrics.runtime = deferred.runtimeMetrics;
    this.closed = false;
    this.outlineJobs = new Set();
    this.paragraphWitnesses = new WeakMap();
    if (deferred?.inflight && !(deferred.inflight instanceof Map))
      throw Error("deferred inflight registry must be a Map");
    for (const [name, fallback] of [
      ["maxPending", 128],
      ["maxBytes", 64 * 2 ** 20],
    ])
      if (deferred && (!Number.isSafeInteger(deferred[name] ?? fallback) || (deferred[name] ?? fallback) < 1))
        throw Error(`invalid deferred verification ${name}`);
    if (deferred && (typeof deferred.retain !== "function" || typeof deferred.admit !== "function"))
      throw Error("deferred verification requires frozen-input retention and host-memory admission");
  }
  runBudget(bytes, compute, options) {
    this.maximumTaskBytes = Math.max(this.maximumTaskBytes ?? 0, bytes);
    return captureSourceTask(
      bytes,
      async () => {
        this.budget.active++;
        this.budget.reserved += bytes;
        this.budget.stats.tasks++;
        this.budget.stats.peakActive = Math.max(this.budget.stats.peakActive, this.budget.active);
        this.budget.stats.peakReservedBytes = Math.max(
          this.budget.stats.peakReservedBytes,
          this.budget.reserved,
        );
        try {
          return await compute();
        } finally {
          this.budget.active--;
          this.budget.reserved -= bytes;
          this.budget.pump();
        }
      },
      () => this.budget.run(bytes, compute, options),
      options,
    );
  }
  phase(readLock, availableMemoryBytes = this.plan.memoryBytes, { preview = false, navigationOwner } = {}) {
    if (this.closed) throw Error("source verification pool is closed");
    if (preview && (!this.deferred || !this.proofCache))
      throw Error("preview verification requires a deferred pool and exact proof cache");
    if (this.budget.active || this.budget.queue.length) {
      if (!preview || this.budget.memoryBytes !== availableMemoryBytes)
        throw Error("source observation phase still active");
    } else this.budget.memoryBytes = availableMemoryBytes;
    let pending, context;
    const localTrees = new Map(),
      proofReads = createSourceProofReadSession();
    if (preview) navigationOwner = undefined;
    const navigationPhase = navigationOwner ? Object.freeze({}) : null;
    const verify = async (input) => {
      if (!navigationPhase && input.navigationOutline) {
        input = { ...input };
        delete input.navigationOutline;
      }
      let markdown, metadataText;
      const readMetadata = async () => {
        if (metadataText === undefined) {
          metadataText =
            typeof input.metadataText === "function" ? await input.metadataText() : input.metadataText;
          if (typeof metadataText !== "string") throw Error("source verification requires metadata bytes");
          if (input.metadataHash && digest(metadataText) !== input.metadataHash)
            throw Error("source verification metadata does not match its captured digest");
        }
        return metadataText;
      };
      const readMarkdown = async () => {
        if (markdown === undefined) {
          markdown = typeof input.markdown === "function" ? await input.markdown() : input.markdown;
          if (typeof markdown !== "string") throw Error("source verification requires Markdown bytes");
          if (input.markdownHash && digest(markdown) !== input.markdownHash)
            throw Error("source verification Markdown does not match its captured digest");
        }
        return markdown;
      };
      const bytes = Math.max(
        MINIMUM_BYTES,
        24 *
          ((input.markdownBytes ??
            (typeof input.markdown === "string" ? Buffer.byteLength(input.markdown) : 0)) +
            (input.metadataBytes ??
              (typeof input.metadataText === "string" ? Buffer.byteLength(input.metadataText) : 0))),
      );
      if (!preview) await this.onActivity?.();
      if (!preview && bytes > this.budget.memoryBytes && this.admit) await this.admit(bytes);
      const inspect = async () => {
        if (this.closed) throw Error("source verification pool is closed");
        this.signal?.throwIfAborted();
        if (!pending) {
          pending = Promise.resolve().then(readLock);
          pending.catch(() => {
            pending = undefined;
          });
        }
        const lockText = await pending;
        let proofFile, proofKey, previousSourceMetadata, previousSourceProof, previousSourceMatchFacts;
        if (this.proofCache && !this.proofCache.force) {
          // The frozen command host deliberately maps its cache root to the
          // persistent store. Adopt that root once; checks below it still
          // reject redirected results directories and individual objects.
          await (this.proofCacheReady ??= (async () => {
            this.proofCache.directory = await physicalCacheDirectory(this.proofCache.directory);
          })());
          context ??= createSourceSession(input.root, { lockText });
          const session = await context;
          const collection = path
            .relative(documentDirectory(input.root, input.document), path.dirname(input.document))
            .split(path.sep)
            .join("/");
          const binding = session.lock.collections[collection]?.documents[path.basename(input.document)];
          const ids = [
            ...new Set(
              [
                binding?.project,
                ...(binding?.sources ?? []).map((s) => s.project),
                ...(binding?.contextProjects ?? []).map((s) => s.project),
              ].filter(Boolean),
            ),
          ].sort();
          if (ids.length) {
            const dependencies = await Promise.all(
              ids.map(async (id) => {
                const project = session.lock.projects[id];
                if (project?.kind !== "local") {
                  const epoch = await sourceProofProjectEpoch(input.root, session, id);
                  return [id, project, epoch];
                }
                // One immutable tree observation per phase, using exactly the
                // snapshot include/exclude/path/mode rules, not a declaration.
                if (!localTrees.has(id))
                  localTrees.set(
                    id,
                    localTreeDigest(input.root, project).catch((error) => {
                      if (safetyFailure(error) || error.name === "AbortError") throw error;
                      return { unavailable: error.message, code: error.code ?? null };
                    }),
                  );
                const tree = await localTrees.get(id);
                // Include observed bytes in the proof identity. A stale local
                // declaration must miss the proof cache and reach the worker,
                // which records unavailable provenance without adopting old answers.
                return [id, project, tree];
              }),
            );
            const documentIdentity = path.relative(input.root, input.document).split(path.sep).join("/");
            const sourceDirectory = documentDirectory(input.root, input.document);
            if (
              !path.resolve(input.document).startsWith(sourceDirectory + path.sep) ||
              documentIdentity.split("/").includes("..")
            )
              throw Error("source proof document escapes its frozen source root");
            const metadataHash = input.metadataHash ?? digest(await readMetadata());
            const proofFor = (markdownHash) =>
              keyOf(
                "source-verification-proof/4",
                this.proofCache.algorithm,
                documentIdentity,
                markdownHash,
                metadataHash,
                Boolean(input.metadataAbsent),
                binding,
                dependencies,
              );
            proofKey = proofFor(input.markdownHash ?? digest(await readMarkdown()));
            proofFile = path.join(this.proofCache.directory, proofKey + ".json");
            const storageOptions = {
              reader: proofReads,
              metadataStore: this.proofCache.metadataStore,
              lazyMetadata: Boolean(this.proofCache.metadataStore),
              projectionKey: this.proofCache.metadataProjectionKey,
              onWork: (counts) => {
                for (const [name, value] of Object.entries(counts))
                  this.metrics[name] = (this.metrics[name] ?? 0) + value;
              },
            };
            let cached = await readProof(proofFile, proofKey, storageOptions);
            if (
              reusableSourceProof(cached) &&
              (!preview ||
                (cached.excerptAudit?.version === 1 &&
                  cached.excerptAudit.inputDigest === (input.markdownHash ?? digest(await readMarkdown()))))
            ) {
              // A cached proof cannot replace durable addressed evidence removed from the checkout.
              if (cached.metadata || cached.metadataReference)
                authenticateSourceProofMetadata(await readMetadata(), { root: input.root, buildOnly: true });
              else parseSourceMetadata(await readMetadata(), { root: input.root, buildOnly: true });
              // Legacy storage is migrated only after its full decoded value and
              // the current durable evidence have passed their original checks.
              if (storageOptions.metadataStore && cached.contextTargetsKey !== storageOptions.projectionKey) {
                const metadata = cached.metadataReference
                  ? await readSourceProofMetadata(cached.metadataReference, {
                      store: storageOptions.metadataStore,
                      onWork: storageOptions.onWork,
                    })
                  : cached.metadata;
                cached = await writeSourceProof(proofFile, proofKey, { ...cached, metadata }, storageOptions);
              }
              // Private computation cache is never presented as source evidence.
              delete cached.sourceMatchFacts;
              this.metrics.proofHits = (this.metrics.proofHits ?? 0) + 1;
              if (cached.file !== undefined) cached.file = sourceMetadataPath(input.document);
              if (cached.metadata) cached.metadata = sourceMetadataForBuild(cached.metadata);
              if (cached.excerptAudit)
                cached.excerptAudit = completedSourceExcerptAudit(cached.excerptAudit, {
                  inputDigest: input.markdownHash ?? digest(await readMarkdown()),
                  proofKey,
                  algorithm: this.proofCache.algorithm,
                });
              return cached;
            }
            const prior = this.proofCache.previous?.[documentIdentity],
              priorKey = /^[a-f0-9]{64}$/u.test(prior?.inputDigest ?? "")
                ? proofFor(prior.inputDigest)
                : null;
            // A preview proof can finish after its page receipt was committed.
            // Find that completed candidate using CURRENT algorithm, metadata,
            // binding and observed project epochs, even if the receipt still
            // records pending verification. The checks below admit its facts.
            if (priorKey) {
              const record = await readProof(
                path.join(this.proofCache.directory, priorKey + ".json"),
                priorKey,
                storageOptions,
              );
              const priorRecord = reusableSourceProof(record) ? record : null;
              const { sourceMatchFacts, ...old } = priorRecord ?? {};
              // Hints can accelerate matching, but never enter the closed
              // source-proof/paragraph-witness evidence contract.
              if (priorRecord?.hash === (input.metadataAbsent ? null : metadataHash))
                previousSourceMatchFacts = sourceMatchFacts;
              if (old?.hash === metadataHash && old.metadataReference) {
                previousSourceMetadata = old.metadataReference;
                if (
                  old.sourceVerificationInput &&
                  old.excerptAudit?.inputDigest === prior.inputDigest &&
                  old.contextTargetsKey === storageOptions.projectionKey
                ) {
                  // The old key was recomputed above with CURRENT algorithm,
                  // metadata, binding and observed source epochs. Durable
                  // addressed evidence must also remain present and authentic.
                  authenticateSourceProofMetadata(await readMetadata(), {
                    root: input.root,
                    buildOnly: true,
                  });
                  previousSourceProof = old;
                  // A completed exact-input proof can move with a proven
                  // plain paragraph edit in preview too. This is not the
                  // deferred full verifier; an unavailable witness retains
                  // the ordinary preview pending path below.
                  if (
                    this.proofCache.authoredReuse &&
                    reusableSourceVerificationInput(old, old.sourceVerificationInput) &&
                    sourceParagraphPositions(old.sourceVerificationInput)
                  ) {
                    const currentDigest = input.markdownHash ?? digest(await readMarkdown());
                    const expected = {
                      previousDigest: prior.inputDigest,
                      currentDigest,
                      documentIdentity,
                      syntaxKey: this.proofCache.authoredReuse.syntaxKey,
                    };
                    let witness = this.paragraphWitnesses.get(input.authoredAudit);
                    if (!matchesSourceParagraphWitness(witness, expected)) {
                      await unchangedAuthoredCodeForParagraph(
                        await readMarkdown(),
                        { ...prior, documentIdentity },
                        {
                          ...this.proofCache.authoredReuse,
                          signal: this.signal,
                          onSourceWitness: (value) => {
                            witness = value;
                          },
                          onWork: storageOptions.onWork,
                        },
                      );
                    }
                    const relocated = relocateSourceParagraphProof(witness, old, expected);
                    if (relocated) {
                      const excerptAudit = completedSourceExcerptAudit(
                        { ...relocated.excerptAudit, inputDigest: currentDigest },
                        { inputDigest: currentDigest, proofKey, algorithm: this.proofCache.algorithm },
                      );
                      const stored = await writeSourceProof(
                        proofFile,
                        proofKey,
                        {
                          ...relocated,
                          ...(previousSourceMatchFacts ? { sourceMatchFacts: previousSourceMatchFacts } : {}),
                          file: sourceMetadataPath(input.document),
                          excerptAudit,
                        },
                        storageOptions,
                      );
                      const { sourceMatchFacts: _privateMatchFacts, ...sources } = stored;
                      this.metrics.sourceParagraphProofReused =
                        (this.metrics.sourceParagraphProofReused ?? 0) + 1;
                      let outline;
                      try {
                        outline = await paragraphNavigationHandoff(
                          { ...input, markdownHash: currentDigest, metadataHash },
                          prior.inputDigest,
                          {
                            owner: navigationOwner,
                            phase: navigationPhase,
                            cacheRoot: this.proofCache.metadataStore?.root,
                            signal: this.signal,
                            witness,
                            expected,
                          },
                        );
                      } catch {
                        this.signal?.throwIfAborted();
                        // This optional projection grants no source admission.
                        // The ordinary reader retains its failure/fallback path.
                        this.metrics.sourceParagraphOutlineFallback =
                          (this.metrics.sourceParagraphOutlineFallback ?? 0) + 1;
                      }
                      if (outline) {
                        this.metrics.sourceParagraphOutlineReused =
                          (this.metrics.sourceParagraphOutlineReused ?? 0) + 1;
                        return { ...sources, navigationOutline: outline };
                      }
                      return sources;
                    }
                  }
                }
              }
            }
            this.metrics.proofMisses = (this.metrics.proofMisses ?? 0) + 1;
          }
        }
        const perform = async (frozenInput, signal = this.signal, execution) => {
          signal?.throwIfAborted();
          const lanes = Math.max(1, Math.min(this.plan.workers, Math.floor(this.budget.memoryBytes / bytes)));
          const requested =
            navigationPhase && input.navigationOutline?.owner === navigationOwner
              ? input.navigationOutline
              : null;
          const navigationRequest = requested
            ? {
                entry: requested.entry,
                recipe: requested.recipe,
                ...(requested.portalOutlineKey ? { portalOutlineKey: requested.portalOutlineKey } : {}),
                reviewVersion: requested.reviewVersion,
                documentIdentity: path.relative(input.root, input.document).split(path.sep).join("/"),
                markdownHash: input.markdownHash ?? digest(await readMarkdown()),
                metadataHash: input.metadataAbsent
                  ? null
                  : (input.metadataHash ?? digest(await readMetadata())),
              }
            : null;
          const sourceInput = { ...frozenInput };
          // The current snapshot/phase owner remains in this coordinator. It
          // is never cloned into the worker or written as source evidence.
          delete sourceInput.navigationOutline;
          delete sourceInput.authoredAudit;
          const result = await this.run(
            execution?.worker ?? WORKER,
            {
              ...sourceInput,
              ...(navigationRequest ? { navigationOutline: navigationRequest } : {}),
              includeExcerptAudit: true,
              previousSourceMetadata,
              previousSourceProof,
              previousSourceMatchFacts,
              sourceMatchRecipe: proofFile ? this.proofCache.algorithm : undefined,
              metadataCacheRoot: this.proofCache?.metadataStore?.root,
              persistSourceMetadata: Boolean(proofFile && this.proofCache?.metadataStore?.root),
              markdown: await readMarkdown(),
              metadataText: await readMetadata(),
              lockText,
              resourcePlan: {
                ...this.plan,
                workers: 1,
                compression: 1,
                io: Math.max(1, Math.floor(this.plan.io / lanes)),
                memoryBytes: bytes,
              },
            },
            { ...execution?.options, signal, observe: true },
          );
          if (result.error) throw deserializeError(result.error);
          if (!result.sources) throw Error("source verification worker returned no evidence");
          for (const [name, count] of Object.entries(result.metrics ?? {}))
            this.metrics[name] = (this.metrics[name] ?? 0) + count;
          signal?.throwIfAborted();
          if (result.sources.excerptAudit)
            result.sources.excerptAudit = completedSourceExcerptAudit(result.sources.excerptAudit, {
              inputDigest: input.markdownHash ?? digest(await readMarkdown()),
              proofKey,
              algorithm: this.proofCache?.algorithm,
            });
          const stored =
            proofFile && reusableSourceProof(result.sources)
              ? await writeSourceProof(
                  proofFile,
                  proofKey,
                  {
                    ...result.sources,
                    ...(result.sourceMatchFacts ? { sourceMatchFacts: result.sourceMatchFacts } : {}),
                  },
                  {
                    metadataStore: this.proofCache.metadataStore,
                    lazyMetadata: Boolean(this.proofCache.metadataStore),
                    projectionKey: this.proofCache.metadataProjectionKey,
                  },
                )
              : result.sources;
          const { sourceMatchFacts: _privateMatchFacts, ...sources } = stored;
          const outline = result.navigationOutline;
          if (
            navigationRequest &&
            outline?.root === input.root &&
            outline.sourcePath === input.document &&
            ["entry", "recipe", "reviewVersion", "documentIdentity", "markdownHash", "metadataHash"].every(
              (field) => outline[field] === navigationRequest[field],
            ) &&
            typeof outline.projection?.title === "string" &&
            Array.isArray(outline.projection.sections)
          ) {
            return {
              ...sources,
              navigationOutline: {
                ...navigationRequest,
                owner: navigationOwner,
                phase: navigationPhase,
                root: input.root,
                sourcePath: input.document,
                projection: outline.projection,
              },
            };
          }
          return sources;
        };
        if (preview) {
          const capturedMarkdown = await readMarkdown(),
            capturedMetadata = await readMetadata();
          // Preserve parsing failures, and never attach stale verification to
          // unexamined metadata just because its YAML was well formed.
          const metadata = input.metadataAbsent
            ? null
            : parseSourceMetadata(capturedMetadata, { root: input.root, buildOnly: true });
          const key =
            proofKey ??
            keyOf(
              "unbound-source-verification/1",
              this.proofCache.algorithm,
              input.document,
              digest(capturedMarkdown),
              digest(capturedMetadata),
              Boolean(input.metadataAbsent),
              digest(lockText),
            );
          const retainedBytes =
            Buffer.byteLength(capturedMarkdown) +
            Buffer.byteLength(capturedMetadata) +
            Buffer.byteLength(lockText);
          const admission = await this.enqueue(
            key,
            { ...input, markdown: capturedMarkdown, metadataText: capturedMetadata, lockText },
            bytes,
            retainedBytes,
            perform,
          );
          return {
            metadata,
            hash: input.metadataAbsent ? null : digest(capturedMetadata),
            file: sourceMetadataPath(input.document),
            diagnostics: [
              {
                reason: "source-verification-pending",
                error: "精确冻结输入的来源核验尚未完成；符号导航已停用",
                ...(admission?.reason
                  ? { pendingReason: admission.reason, projects: admission.projects }
                  : {}),
              },
            ],
          };
        }
        return perform(input);
      };
      if (preview) return inspect();
      const result = await this.runBudget(bytes, inspect, {
        object: input.document,
        action: "核验文档来源准入",
      });
      await this.onActivity?.();
      return result;
    };
    const outline = navigationPhase
      ? (input) => {
          if (this.closed) return Promise.reject(Error("source verification pool is closed"));
          if (input.owner !== navigationOwner)
            return Promise.reject(Error("navigation outline requires its current capture owner"));
          const bytes = Math.max(
            MINIMUM_BYTES,
            24 * ((input.markdownBytes ?? 0) + (input.metadataBytes ?? 0)),
          );
          const job = (async () => {
            if (bytes > this.budget.memoryBytes && this.admit) await this.admit(bytes);
            return this.runBudget(
              bytes,
              async () => {
                if (this.closed) throw Error("source verification pool is closed");
                this.backgroundSignal.throwIfAborted();
                // Frozen strings are materialized only after admission. Queued large
                // documents retain descriptors, not another copy of every source.
                const { owner: _owner, markdown, metadataText, ...task } = input;
                const began = performance.now();
                const result = await this.run(
                  OUTLINE_WORKER,
                  {
                    ...task,
                    markdown: await markdown(),
                    ...(metadataText ? { metadataText: await metadataText() } : {}),
                    resourcePlan: { ...this.plan, workers: 1, compression: 1, io: 1, memoryBytes: bytes },
                  },
                  { signal: this.backgroundSignal, observe: true },
                );
                if (result.error) throw deserializeError(result.error);
                if (!result.projection) throw Error("navigation worker returned no outline");
                for (const [name, count] of Object.entries(result.metrics ?? {}))
                  this.metrics[name] = (this.metrics[name] ?? 0) + count;
                this.metrics.sourceNavigationWorkers = (this.metrics.sourceNavigationWorkers ?? 0) + 1;
                this.metrics.sourceNavigationWorkerBytes =
                  (this.metrics.sourceNavigationWorkerBytes ?? 0) + (input.markdownBytes ?? 0);
                this.metrics.sourceNavigationWorkerMs =
                  (this.metrics.sourceNavigationWorkerMs ?? 0) + performance.now() - began;
                this.backgroundSignal.throwIfAborted();
                return result.projection;
              },
              { object: input.file, action: "采集文档目录" },
            );
          })();
          this.outlineJobs.add(job);
          job.finally(() => this.outlineJobs.delete(job)).catch(() => {});
          return job;
        }
      : undefined;
    return Object.defineProperties(verify, {
      navigationPhase: { value: navigationPhase },
      outline: { value: outline },
    });
  }
  /** Lexical author audit has no source-tree dependencies: retain its exact
   * Markdown string in the same bounded queue, without pinning an unused tree. */
  async authored(input, { required = false } = {}) {
    if (this.closed) throw Error("source verification pool is closed");
    if (!this.deferred || !this.proofCache)
      throw Error("authored audit requires deferred verification and exact proof cache");
    this.backgroundSignal.throwIfAborted();
    let markdown, paragraphWitness;
    const read = async () => {
      markdown ??= typeof input.markdown === "function" ? await input.markdown() : input.markdown;
      if (typeof markdown !== "string" || (input.markdownHash && digest(markdown) !== input.markdownHash))
        throw Error("authored audit Markdown does not match its captured digest");
      return markdown;
    };
    const inputDigest = input.markdownHash ?? digest(await read());
    const algorithm = input.algorithm ?? this.proofCache.algorithm;
    const foreground = required && this.foregroundAuthor;
    const key = authoredAuditKey(algorithm, inputDigest);
    const present = (cached) => {
      const result = { ...cached, key, inputDigest, algorithm, status: "completed" };
      if (required) assertAuthoredAudit(result, { algorithm, inputDigest, sourcePath: input.document });
      if (paragraphWitness) this.paragraphWitnesses.set(result, paragraphWitness);
      return result;
    };
    const directory = await physicalCacheDirectory(this.proofCache.directory);
    const file = path.join(directory, "author-" + key + ".json");
    if (!foreground && !this.proofCache.force) {
      const cached = await readProof(file, key);
      if (cached) {
        this.metrics.authoredHits = (this.metrics.authoredHits ?? 0) + 1;
        return present(cached);
      }
    }
    this.metrics.authoredMisses = (this.metrics.authoredMisses ?? 0) + 1;
    await read();
    const retainedBytes = Buffer.byteLength(markdown),
      bytes = Math.max(MINIMUM_BYTES, retainedBytes * 24);
    if (required) await this.onActivity?.();
    if (required && bytes > this.budget.memoryBytes && this.admit) await this.admit(bytes);
    const queued = await this.enqueue(
      (foreground ? "foreground-author-" : "author-") + key,
      { ...input, markdown },
      bytes,
      retainedBytes,
      async (_input, _signal, execution) => {
        this.backgroundSignal.throwIfAborted();
        let sources;
        if (!foreground && !this.proofCache.force && this.proofCache.authoredReuse && input.root) {
          const identity = path.relative(input.root, input.document).split(path.sep).join("/");
          const previous = this.proofCache.previous?.[identity];
          if (
            previous &&
            /^[a-f0-9]{64}$/u.test(previous.inputDigest ?? "") &&
            previous.authorKey === authoredAuditKey(algorithm, previous.inputDigest)
          ) {
            const prior = await readProof(
              path.join(directory, "author-" + previous.authorKey + ".json"),
              previous.authorKey,
            );
            if (
              exactAuthoredAudit(
                {
                  ...prior,
                  key: previous.authorKey,
                  algorithm,
                  inputDigest: previous.inputDigest,
                  status: "completed",
                },
                { algorithm, inputDigest: previous.inputDigest },
              ) &&
              !prior.gate.failures.length &&
              (await unchangedAuthoredCodeForParagraph(
                markdown,
                { ...previous, documentIdentity: identity },
                {
                  ...this.proofCache.authoredReuse,
                  signal: this.backgroundSignal,
                  onSourceWitness: (value) => {
                    paragraphWitness = value;
                  },
                  onWork: (counts) => {
                    for (const [name, count] of Object.entries(counts))
                      this.metrics[name] = (this.metrics[name] ?? 0) + count;
                  },
                },
              ))
            )
              sources = prior;
          }
        }
        const result = sources
          ? { sources }
          : await this.run(
              execution?.worker ?? AUTHOR_WORKER,
              {
                kind: "authored-code",
                document: input.document,
                markdown,
                admittedSyntax: required
                  ? this.admittedSyntax?.forAuthor(input.document, inputDigest, retainedBytes)
                  : undefined,
                resourcePlan: { ...this.plan, workers: 1, compression: 1, io: 1, memoryBytes: bytes },
              },
              { ...execution?.options, signal: this.backgroundSignal, observe: true },
            );
        if (result.error) throw deserializeError(result.error);
        if (!result.sources?.summary || !result.sources?.gate)
          throw Error("authored audit worker returned no diagnostics");
        for (const [name, count] of Object.entries(result.metrics ?? {}))
          this.metrics[name] = (this.metrics[name] ?? 0) + count;
        this.backgroundSignal.throwIfAborted();
        if (foreground) this.metrics.authoredForeground = (this.metrics.authoredForeground ?? 0) + 1;
        else await writeSourceProof(file, key, result.sources);
        return result.sources;
      },
      {
        retain: false,
        execution: !foreground,
        registry: !foreground,
        hostOwnedMemory: foreground || (required && this.authorHostMemoryOwned),
        waitForCapacity: required,
      },
    );
    if (required) {
      if (queued?.job) {
        const result = await joinAudit(queued.job, this.backgroundSignal);
        if (foreground && result?.summary) return present(result);
      }
      const cached = await readProof(file, key);
      if (cached) return present(cached);
      throw Object.assign(Error("精确输入的作者质量检查无法取得执行资源或证明"), {
        code: "QUALITY_PENDING",
        reason: queued?.reason,
      });
    }
    return { key, inputDigest, algorithm, status: "pending" };
  }
  async enqueue(
    key,
    input,
    bytes,
    retainedBytes,
    perform,
    {
      retain = true,
      execution: retainCode = true,
      registry = true,
      hostOwnedMemory = false,
      waitForCapacity = false,
    } = {},
  ) {
    this.backgroundSignal.throwIfAborted();
    if (this.closed) throw Error("source verification pool is closed");
    if (this.pending.has(key)) {
      this.deferredMetrics.coalesced++;
      return { job: this.pending.get(key) };
    }
    const globalKey =
      registry && this.deferred.inflight
        ? path.join(await (this.registryDirectory ??= physicalCacheDirectory(this.proofCache.directory)), key)
        : null;
    if (globalKey && this.deferred.inflight.has(globalKey)) {
      this.deferredMetrics.coalesced++;
      return { job: this.deferred.inflight.get(globalKey) };
    }
    const maxPending = this.deferred.maxPending ?? 128,
      maxBytes = this.deferred.maxBytes ?? 64 * 2 ** 20;
    const registered = this.deferred.inflight;
    for (;;) {
      this.backgroundSignal.throwIfAborted();
      if (this.closed) throw Error("source verification pool is closed");
      // A required caller may have waited while another caller registered the
      // same exact input. Recheck coalescing before acquiring queue capacity.
      const known = this.pending.get(key) ?? (globalKey && registered?.get(globalKey));
      if (known) {
        this.deferredMetrics.coalesced++;
        return { job: known };
      }
      const privateJobs = [...this.pending.values()].filter((job) => !job.globalKey);
      const blockers = registered ? [...registered.values(), ...privateJobs] : [...this.pending.values()];
      const pendingBytes = blockers.reduce((total, job) => total + job.retainedBytes, 0);
      if (
        blockers.length < maxPending &&
        pendingBytes + retainedBytes <= maxBytes &&
        bytes <= this.budget.memoryBytes
      )
        break;
      // Preview remains a bounded, non-blocking offer. Required author work may
      // wait only for an existing owner that can actually release capacity;
      // permanently oversized inputs retain the original pending diagnostic.
      if (
        waitForCapacity &&
        retainedBytes <= maxBytes &&
        bytes <= this.budget.memoryBytes &&
        blockers.length
      ) {
        await waitForAuditCapacity(blockers, this.backgroundSignal);
        continue;
      }
      this.deferredMetrics.dropped++;
      return { status: "pending", reason: "audit-budget-unavailable" };
    }
    // Reserve before the asynchronous pin so concurrent probes coalesce too.
    const job = {
      key,
      globalKey,
      bytes,
      retainedBytes,
      ready: null,
      started: false,
      owner: this,
      hostOwnedMemory,
    };
    job.completion = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });
    job.completion.catch(() => {});
    this.pending.set(key, job);
    if (globalKey) this.deferred.inflight.set(globalKey, job);
    this.pendingBytes += retainedBytes;
    this.deferredMetrics.queued++;
    this.updateDeferredMetrics();
    job.ready = (async () => {
      let retained, execution, releasing;
      const release = () =>
        (releasing ??= (async () => {
          const results = await Promise.allSettled([
            Promise.resolve().then(() => execution?.release?.()),
            Promise.resolve().then(() => retained?.release?.()),
          ]);
          const failures = results
            .filter((result) => result.status === "rejected")
            .map((result) => result.reason);
          if (failures.length) throw new AggregateError(failures, "audit input release failed");
        })());
      try {
        if (retain) {
          retained = await this.deferred.retain({
            key,
            root: input.root,
            document: input.document,
            markdown: input.markdown,
            metadataText: input.metadataText,
            lockText: input.lockText,
            signal: this.backgroundSignal,
          });
          if (retained?.status === "pending") {
            job.pendingReason = retained;
            this.deferredMetrics.unretained = (this.deferredMetrics.unretained ?? 0) + 1;
            return;
          }
          if (typeof retained?.release !== "function" || !path.isAbsolute(retained.root ?? ""))
            throw Error("invalid frozen source retention");
        }
        const retainExecution = async () => {
          execution = await this.deferred.retainExecution({ key, signal: this.backgroundSignal });
          if (execution?.status === "pending") {
            job.pendingReason = execution;
            this.deferredMetrics.unretained = (this.deferredMetrics.unretained ?? 0) + 1;
            return false;
          }
          if (typeof execution?.release !== "function" || execution.worker?.protocol !== "file:")
            throw Error("invalid frozen audit execution");
          return true;
        };
        if (
          retainCode &&
          this.deferred.retainExecution &&
          !this.deferred.executionDeferred &&
          !(await retainExecution())
        ) {
          await release();
          return;
        }
        let frozenInput = input;
        if (retained) {
          const root = await realpath(retained.root),
            relative = path.relative(input.root, input.document);
          if (!relative || relative.split(path.sep).includes("..") || path.isAbsolute(relative))
            throw Error("source proof document escapes retained root");
          frozenInput = { ...input, root, document: path.join(root, relative) };
        }
        job.release = release;
        job.perform = async () => {
          if (
            retainCode &&
            this.deferred.retainExecution &&
            this.deferred.executionDeferred &&
            !(await retainExecution())
          )
            return;
          return perform(frozenInput, this.backgroundSignal, execution);
        };
      } catch (error) {
        await release();
        throw error;
      }
    })();
    // Retention errors are observed both by admission and drain; no detached rejection.
    job.ready.catch(() => {});
    try {
      await job.ready;
      if (job.pendingReason) {
        this.removePending(job);
        return job.pendingReason;
      }
    } catch (error) {
      job.error = error;
      if (!job.started) this.removePending(job);
      throw error;
    }
    // A running drain owns joining the job, but must not postpone submitting
    // it to the shared WorkBudget until its previous snapshot has completed.
    this.deferredPump?.();
    return { job };
  }
  removePending(job) {
    if (this.pending.get(job.key) !== job) return;
    this.pending.delete(job.key);
    if (job.globalKey && this.deferred.inflight.get(job.globalKey) === job)
      this.deferred.inflight.delete(job.globalKey);
    this.pendingBytes -= job.retainedBytes;
    this.updateDeferredMetrics();
    if (job.error) job.reject(job.error);
    else job.resolve(job.pendingReason ?? job.result);
  }
  updateDeferredMetrics() {
    this.deferredMetrics.pending = this.pending.size;
    this.deferredMetrics.bytes = this.pendingBytes;
    this.deferredMetrics.peakBytes = Math.max(this.deferredMetrics.peakBytes, this.pendingBytes);
  }
  start() {
    const work = this.drain();
    work.catch(() => {});
    return work;
  }
  drain() {
    if (this.draining) return this.draining;
    const failures = [],
      running = new Set();
    const perform = async (job) => {
      let releaseMemory;
      try {
        await job.ready;
        if (job.pendingReason) return;
        await this.runBudget(
          job.bytes,
          async () => {
            this.backgroundSignal.throwIfAborted();
            // Required checks can run inside the caller's existing
            // production lease. Ownership is fixed on the new job;
            // a borrower cannot reclassify another pool's background work.
            if (!job.hostOwnedMemory) {
              releaseMemory = await this.deferred.admit(job.bytes, { signal: this.backgroundSignal });
              if (typeof releaseMemory !== "function") throw Error("invalid background host-memory lease");
            }
            this.backgroundSignal.throwIfAborted();
            this.deferredMetrics.active++;
            try {
              job.result = await job.perform();
              if (!job.pendingReason) this.deferredMetrics.completed++;
            } finally {
              this.deferredMetrics.active--;
            }
          },
          { object: job.key, action: "后台核验冻结文档来源" },
        );
      } catch (error) {
        job.error = error;
        if (this.backgroundSignal.aborted) this.deferredMetrics.cancelled++;
        else {
          this.deferredMetrics.failed++;
          failures.push(error);
        }
      } finally {
        try {
          await releaseMemory?.();
        } catch (error) {
          job.error ??= error;
          failures.push(error);
        }
        try {
          await job.release?.();
        } catch (error) {
          job.error ??= error;
          failures.push(error);
        }
        this.removePending(job);
      }
    };
    const pump = () => {
      for (const job of this.pending.values()) {
        if (job.started) continue;
        job.started = true;
        const work = perform(job).finally(() => running.delete(work));
        running.add(work);
      }
    };
    const work = Promise.resolve().then(async () => {
      try {
        pump();
        // enqueue also pumps new jobs while this join is pending. Snapshot
        // waiting is only a cleanup join, never the execution admission gate.
        while (running.size) await Promise.all([...running]);
        if (failures.length) throw new AggregateError(failures, "deferred source verification failed");
      } finally {
        // Clear dispatch and ownership in the same turn as the final empty-set
        // check. A later required enqueue starts a new drain, never a job that
        // the settling drain has already stopped owning.
        this.deferredPump = null;
        this.draining = null;
      }
    });
    this.draining = work;
    this.deferredPump = pump;
    pump();
    return work;
  }
  async close({ cancel = true } = {}) {
    this.closed = true;
    if (cancel) this.backgroundAbort.abort(new DOMException("source verification closed", "AbortError"));
    try {
      await this.drain();
    } finally {
      await Promise.allSettled(this.outlineJobs);
    }
  }
}
