import {
  hasNativeSemanticContributions,
  captureSemanticContributions,
} from "../semantic/article/semantic-contributions.mjs";
import { nativeSyntaxIndex } from "../document/syntax/markdown-syntax.mjs";
import { hydrateSourceTask } from "../source/metadata/source-metadata-reference.mjs";
import { serialize, deserialize } from "node:v8";
import { DocumentOperationQueue } from "../document/document-operation-queue.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { renderDocumentPage } from "../document/page/document-page-driver.mjs";
import { contentPageTransport } from "../content/content-page-product.mjs";
import { digest, keyOf } from "../storage/content-identity.mjs";
import { ContentStore, CompilerSession } from "../storage/store.mjs";
import { DocumentCompilerSession } from "../document/document-session.mjs";
import { bindDocumentAlgorithms, documentTaskOptions } from "../document/document-task-options.mjs";
import { documentTaskLocation } from "../document/document-task-location.mjs";
import { syntaxSessionStore } from "../document/syntax/syntax-session-store.mjs";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { readSourceProofMetadata } from "../source/verification/source-proof-storage.mjs";
import { immutable } from "../kernel/value-runtime.mjs";
import {
  PublicArticleBindingState,
  preparedArticleUnitAt,
} from "../semantic/article/semantic-page-state.mjs";
import { prepareSemanticArticle, readSemanticPageUnit } from "../semantic/blocks/semantic-block-page.mjs";
import { UnitArticleState } from "../article/units/unit-article-state.mjs";
import { projectStructuredSearchPage } from "../search/projection/page-search-record.mjs";
import { saveSearchProjection } from "../search/projection/search-projection.mjs";
import { validateUnitSelection } from "../kernel/unit-demand-runtime.mjs";
import { unitDeliveryResource } from "../article/units/unit-delivery-reader.mjs";
import {
  articleDeliveryPlanOf,
  articleDeliveryDelta,
  captureArticleDeliveryPlan,
} from "../article/article-delivery-plan.mjs";
import {
  openArticleDeliveryPlan,
  selectStoredUnitDeliveries,
  saveArticleDeliveryPlan,
} from "../article/article-delivery-store.mjs";
import { ResidentCacheBudget } from "../storage/cache/resident-cache-budget.mjs";
import { PreparedUnitReader } from "../article/units/prepared-unit-reader.mjs";
import { verifySemanticBlock } from "../semantic/blocks/semantic-block-proof.mjs";
import { selectUnitDeliveries } from "../article/units/unit-delivery-selection.mjs";
import { readDocumentArtifact } from "../document/input/document-cache.mjs";
import { demandDirectoryRange } from "../article/demand/demand-directory.mjs";
import { projectDemandPublic } from "../article/demand/demand-public-projection.mjs";
import { placeUnitDelivery, unitOwnerBindingsAvailable } from "../article/units/unit-delivery.mjs";
import { produceTocPayload } from "../../scripts/page/toc-payload.mjs";
const promotedUnits = new WeakMap();
const hash = /^[a-f0-9]{64}$/u;
const developmentHeaderTaskFields = [
  "id",
  "collection",
  "relative",
  "sourcePath",
  "documentPath",
  "hash",
  "title",
  "pipeline",
  "commentReview",
  "searchIncludeInSite",
];
const developmentIdentityFields = [
  "kit",
  "frontKey",
  "syntaxKey",
  "domainKey",
  "webKey",
  "codeKey",
  "regionKey",
  "analysisKey",
  "preparedKey",
  "pageKey",
  "compositionKey",
  "closedSourceKey",
  "nativeSourceKey",
  "sourceProductKey",
  "outlineKey",
  "articleKey",
  "payloadKey",
  "minimapImplementation",
];
const pick = (value, fields) =>
  Object.fromEntries(fields.filter((name) => value[name] !== undefined).map((name) => [name, value[name]]));

/** Captured from the same task dispatched to the production worker. No guessed
 * symbol tables, title data or independent development semantics. */
export async function captureDevelopmentDocument(store, data) {
  data = bindDocumentAlgorithms(data);
  const task = {};
  for (const name of [
    "id",
    "collection",
    "relative",
    "sourcePath",
    "documentPath",
    "hash",
    "title",
    "pipeline",
    "checks",
    "frontKey",
    "sourceMetadata",
    "sourceMetadataReference",
    "sourceMetadataHash",
    "sourceDiagnostics",
    "commentReview",
    "revision",
    "assetBytes",
    "inlineAppInputs",
    "inlineAppKey",
    "exampleAssets",
    "exampleKey",
    "symbols",
    "chapters",
    "identity",
    "navigation",
    "searchIncludeInSite",
    "symbolRuntime",
    "symbolStyles",
    "symbolPackContexts", // retained old development recipes
    "symbolRecordRoots",
  ])
    if (data.task[name] !== undefined) task[name] = data.task[name];
  // Legacy proof-file references cannot outlive their checkout. New CAS refs
  // are retained by the capsule's ordinary content-addressed closure.
  if (task.sourceMetadataReference?.kind === "source-proof-metadata") {
    if (task.sourceMetadata != null) throw TypeError("ambiguous captured development source metadata");
    task.sourceMetadata = await readSourceProofMetadata(task.sourceMetadataReference);
    delete task.sourceMetadataReference;
  }
  if (
    task.sourceMetadataReference !== undefined &&
    (task.sourceMetadata != null || task.sourceMetadataHash !== task.sourceMetadataReference.sourceHash)
  )
    throw TypeError("ambiguous captured development source metadata");
  const raw = data.task.md === undefined ? await readFile(task.sourcePath) : Buffer.from(data.task.md);
  if (digest(raw) !== task.hash) throw Error("document changed while capturing development recipe");
  const value = {
    version: 1,
    kind: "development-compilation",
    task,
    source: await store.put(raw),
    // A native source consumer recompiles the accepted bytes with the normal
    // task's neutral-quality and source-fact inputs. Draft consumers keep
    // their own admission: an old audit cannot authorize edited Markdown.
    compilationAdmission: pick(data.task, ["authoredAudit", "qualityAlgorithm", "sourceExcerptAudit"]),
  };
  // Keep the core frontend and asset inputs in the full recipe. The small
  // document header carries only the shared identity fields.
  Object.assign(
    value,
    pick(data, [...developmentIdentityFields, "frontCoreKey", "assets", "sharedResources"]),
  );
  const compilation = await store.put(serialize(value));
  const body = await store.put(
    serialize({
      version: 3,
      kind: "development-document",
      compilation,
      task: pick(task, developmentHeaderTaskFields),
      source: value.source,
      ...pick(value, developmentIdentityFields),
    }),
  );
  return { version: 1, sourcePath: task.sourcePath, relative: task.relative, sourceDigest: task.hash, body };
}

/** Bind the artifact returned by the successful production worker to the same
 * frozen recipe. Runs after rendering, before the build receipt is committed. */
export async function captureDevelopmentBaseline(
  store,
  reference,
  documentArtifact,
  articleDelivery,
  syntaxReference,
  pageTemplate,
) {
  const bytes = await store.get(reference.body);
  if (!bytes) throw Error("development capsule disappeared before baseline capture");
  const value = deserialize(bytes);
  if (
    value.version !== 3 ||
    value.kind !== "development-document" ||
    value.task?.hash !== reference.sourceDigest ||
    value.task?.sourcePath !== reference.sourcePath ||
    value.task?.relative !== reference.relative
  )
    throw Error("development baseline recipe mismatch");
  const document = await readDocumentArtifact(store, documentArtifact, {
    sourceDigest: reference.sourceDigest,
    commentReview: value.task.commentReview,
    references: false,
  });
  if (document.storageVersion === 2) return reference; // Explicit legacy/full-body boundary.
  syntaxReference ??= await syntaxSessionStore(store.root, value.syntaxKey)?.reference(
    documentTaskLocation(value.task, { includeImages: false }).sourcePath,
    reference.sourceDigest,
  );
  const body = await store.put(
    serialize({
      ...value,
      baseline: {
        document: documentArtifact,
        ...(syntaxReference ? { syntax: syntaxReference } : {}),
        ...(articleDelivery ? { articleDelivery } : {}),
        ...(pageTemplate ? { pageTemplate } : {}),
      },
    }),
  );
  return { ...reference, body };
}

/** Long-lived editor consumer of the compiler contract. Recipes come only
 * from an accepted build; arbitrary HTTP callers cannot provide compiler paths. */
export class DevelopmentDocuments {
  constructor({ cacheRoot, maxDocuments = 4, memoryBytes = 8 * 2 ** 30, hostBudget = false } = {}) {
    this.store = new ContentStore(cacheRoot);
    if (!Number.isSafeInteger(maxDocuments) || maxDocuments < 1)
      throw Error("invalid document session budget");
    this.maxDocuments = maxDocuments;
    if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 64 * 2 ** 20)
      throw Error("invalid development cache budget");
    this.memoryBytes = memoryBytes;
    this.residency = new ResidentCacheBudget(memoryBytes);
    this.hostBudget = hostBudget;
    this.desiredMemoryBytes = memoryBytes;
    this.configuredMaxDocuments = maxDocuments;
    this.perDocumentBytes = Math.max(1, Math.floor(memoryBytes / maxDocuments));
    this.activeOperations = 0;
    this.resourceTransition = null;
    this.activity = new AsyncLocalStorage();
    this.operations = new DocumentOperationQueue();
    this.opening = new Map();
    this.openTail = Promise.resolve();
    this.idleWaiters = new Set();
    this.documents = new Map();
    this.closed = false;
  }
  async withActivity(operation) {
    if (this.activity.getStore()) return operation();
    while (this.resourceTransition) await this.resourceTransition.catch(() => {});
    if (this.closed) throw Error("development documents closed");
    const context = { states: new Map() };
    this.activeOperations++;
    try {
      return await this.activity.run(context, operation);
    } finally {
      for (const [state, unpin] of context.states) {
        state.users--;
        unpin();
      }
      this.activeOperations--;
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }
  async withDocument(reference, signal, operation) {
    return this.withActivity(async () => {
      const state = await this.open(reference);
      return this.operations.run(
        state,
        () => {
          if (this.closed) throw Error("development documents closed");
          return operation(state);
        },
        { signal },
      );
    });
  }
  /** Reuse an accepted build's actual task, proofs and implementation recipes
   * for another native source consumer. The callback runs under the same
   * document lease/queue; it receives no fabricated author or source receipt. */
  async withCompilation(reference, signal, operation) {
    return this.withDocument(reference, signal, async (state) => {
      await this.prepareCompilationInputs(state);
      signal?.throwIfAborted();
      return operation({
        data: {
          ...state.data,
          task: {
            ...(state.compilationTask ?? state.data.task),
            ...state.data.compilationAdmission,
          },
        },
        session: state.cache,
        semanticKernel: state.semanticKernel,
      });
    });
  }
  /** Accepted semantic output and its original syntax placement. This does
   * not compile a draft or re-authorize edited source bytes. */
  async withAcceptedSource(reference, signal, operation) {
    return this.withDocument(reference, signal, async (state) => {
      if (!state.data.baseline?.document) return null;
      await this.prepareCompilation(state);
      const document = documentTaskLocation(state.data.task, { includeImages: false }).sourcePath;
      const compiled = await readDocumentArtifact(this.store, state.data.baseline.document, {
        sourceDigest: reference.sourceDigest,
        commentReview: state.data.task.commentReview,
        includePlan: true,
        signal,
      });
      const syntax = state.session.inputs.entries.get(document)?.session.current;
      // Older accepted artifacts store plain contribution records. Restore
      // their native occurrence identity against the same accepted syntax.
      const result =
        compiled.semanticDocument && !hasNativeSemanticContributions(compiled.semanticDocument)
          ? {
              ...compiled,
              semanticDocument: captureSemanticContributions(
                compiled.semanticDocument,
                nativeSyntaxIndex(syntax),
              ),
            }
          : compiled;
      return operation({ compiled: result, syntax, data: state.data });
    });
  }
  async withGeneration(generation, signal, operation) {
    return this.withActivity(async () => {
      const state = this.find(generation);
      return this.operations.run(
        state,
        () => {
          if (this.closed) throw Error("development documents closed");
          // An earlier queued admission may have superseded the requested input.
          if (this.find(generation) !== state) throw Error("development document session changed");
          return operation(state);
        },
        { signal },
      );
    });
  }
  pinState(state) {
    const context = this.activity.getStore();
    if (context && !context.states.has(state)) {
      context.states.set(state, state.session.inputs.pin());
      state.users = (state.users ?? 0) + 1;
    }
    return state;
  }
  waitForIdle() {
    if (this.closed) throw Error("development documents closed");
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }
  async open(reference) {
    return this.withActivity(async () => {
      await this.ensureHostBudget();
      const prior = this.documents.get(reference?.sourcePath);
      if (prior?.body === reference?.body) {
        if (
          prior.reference.relative !== reference.relative ||
          prior.reference.sourceDigest !== reference.sourceDigest
        )
          throw Error("development document recipe identity mismatch");
        this.documents.delete(reference.sourcePath);
        this.documents.set(reference.sourcePath, prior);
        return this.pinState(prior);
      }
      const key = JSON.stringify([
        reference?.sourcePath,
        reference?.body,
        reference?.relative,
        reference?.sourceDigest,
      ]);
      let work = this.opening.get(key);
      if (!work) {
        work = this.openTail.then(() => this.openState(reference));
        this.opening.set(key, work);
        this.openTail = work.then(
          () => undefined,
          () => undefined,
        );
      }
      try {
        return this.pinState(await work);
      } finally {
        if (this.opening.get(key) === work) this.opening.delete(key);
      }
    });
  }
  async ensureHostBudget() {
    if (this.hostBudget && !this.closed) {
      this.hostLeasePromise ??= (async () => {
        const { acquireHostMemory } = await import("../execution/resources/host-memory-budget.mjs");
        const requestedBytes = Math.ceil(this.desiredMemoryBytes * 1.25);
        const lease = await acquireHostMemory({
          requestedBytes,
          minimumBytes: Math.min(requestedBytes, 256 * 2 ** 20),
          purpose: "development-documents",
          scope: this.store.root,
          reclaim: (request) => this.reclaimIdle(request),
        });
        this.memoryBytes = Math.floor(lease.bytes * 0.8);
        this.residency.resize(this.memoryBytes);
        this.maxDocuments = Math.max(
          1,
          Math.min(this.configuredMaxDocuments, Math.floor(this.memoryBytes / this.perDocumentBytes)),
        );
        return lease;
      })().catch((error) => {
        this.hostLeasePromise = null;
        throw error;
      });
      await this.hostLeasePromise;
    }
    if (this.hostBudget && !this.closed && this.memoryBytes < this.desiredMemoryBytes) {
      this.budgetGrowth ??= (async () => {
        const lease = await this.hostLeasePromise;
        await lease.resize(Math.ceil(this.desiredMemoryBytes * 1.25), {
          minimum: Math.min(lease.bytes, 256 * 2 ** 20),
        });
        this.memoryBytes = Math.floor(lease.bytes * 0.8);
        this.residency.resize(this.memoryBytes);
        this.maxDocuments = Math.max(
          1,
          Math.min(this.configuredMaxDocuments, Math.floor(this.memoryBytes / this.perDocumentBytes)),
        );
      })().finally(() => {
        this.budgetGrowth = null;
      });
      await this.budgetGrowth;
    }
  }
  async openState(reference) {
    await this.ensureHostBudget();
    if (this.closed || reference?.version !== 1 || !hash.test(reference.body))
      throw Error("invalid development document recipe");
    const prior = this.documents.get(reference.sourcePath);
    if (prior?.body === reference.body) {
      if (
        prior.reference.relative !== reference.relative ||
        prior.reference.sourceDigest !== reference.sourceDigest
      )
        throw Error("development document recipe identity mismatch");
      this.documents.delete(reference.sourcePath);
      this.documents.set(reference.sourcePath, prior);
      return this.pinState(prior);
    }
    const bytes = await this.store.get(reference.body);
    if (!bytes) throw Error("development document recipe is missing or corrupt; rebuild baseline");
    let value;
    try {
      value = deserialize(bytes);
    } catch {
      throw Error("invalid development document encoding");
    }
    if (
      value.version !== 3 ||
      value.kind !== "development-document" ||
      !hash.test(value.compilation) ||
      value.task?.sourcePath !== reference.sourcePath ||
      value.task?.relative !== reference.relative ||
      value.task?.hash !== reference.sourceDigest ||
      !hash.test(value.regionKey) ||
      !hash.test(value.preparedKey) ||
      !hash.test(value.analysisKey) ||
      !hash.test(value.pageKey) ||
      !hash.test(value.minimapImplementation) ||
      typeof value.kit !== "string"
    )
      throw Error("development document recipe identity mismatch");

    if (prior) {
      while (prior.users > 0) await this.waitForIdle();
      this.documents.delete(reference.sourcePath);
      await prior.session.close();
      prior.baselineUnitReader?.clear();
      this.clearDeliveryPlans(prior);
    }
    while (this.documents.size >= this.maxDocuments) {
      const available = [...this.documents.entries()].find(([, state]) => !(state.users > 0));
      if (!available) {
        await this.waitForIdle();
        continue;
      }
      const [key, state] = available;
      this.documents.delete(key);
      await state.session.close();
      state.baselineUnitReader?.clear();
      this.clearDeliveryPlans(state);
    }
    const cacheBudget = this.desiredMemoryBytes;
    const state = {
      body: reference.body,
      cacheBudget,
      reference: Object.freeze({
        version: reference.version,
        body: reference.body,
        sourcePath: reference.sourcePath,
        relative: reference.relative,
        sourceDigest: reference.sourceDigest,
      }),
      data: immutable({ ...value, cacheRoot: this.store.root }),
      semanticKernel: null,
      // Caches borrow unused capacity from one charged host reservation. The
      // document count bounds sessions, without preallocating equal slices.
      // Demand consumers share authenticated metadata, but only explicit
      // complete() verifies the original semantic-body closure. Residency is
      // separate from purpose: search cannot grant page-resource authority.
      session: new DocumentCompilerSession(
        { maxBytes: cacheBudget, maxSourceBytes: 24 * 2 ** 20, residency: this.residency },
        { demandReader: { maxBytes: cacheBudget, deliveryBytes: cacheBudget, residency: this.residency } },
      ),
      cache: new CompilerSession(this.store.root),
      draft: null,
    };
    if (this.closed) {
      await state.session.close();
      state.baselineUnitReader?.clear();
      this.clearDeliveryPlans(state);
      throw Error("development documents closed during admission");
    }
    this.pinState(state);
    this.documents.set(reference.sourcePath, state);
    return state;
  }
  unitReader(state) {
    return (
      state.session.demandRuntime?.reader ??
      (state.baselineUnitReader ??= new PreparedUnitReader(this.store, {
        maxBytes: state.cacheBudget,
        deliveryBytes: state.cacheBudget,
        residency: this.residency,
      }))
    );
  }
  async loadCompilation(state) {
    if (state.compilationLoaded) return {};
    const began = performance.now();
    const header = state.data,
      bytes = await this.store.get(header.compilation);
    if (!bytes) throw Error("development compilation recipe is missing");
    let value;
    try {
      value = deserialize(bytes);
    } catch {
      throw Error("invalid development compilation encoding");
    }
    if (
      value?.version !== 1 ||
      value.kind !== "development-compilation" ||
      value.source !== header.source ||
      digest(serialize(pick(value.task ?? {}, developmentHeaderTaskFields))) !==
        digest(serialize(header.task)) ||
      keyOf(pick(value, developmentIdentityFields)) !== keyOf(pick(header, developmentIdentityFields))
    )
      throw Error("development compilation identity mismatch");
    state.data = immutable({
      ...header,
      ...value,
      version: 3,
      baseline: header.baseline,
      cacheRoot: this.store.root,
    });
    state.compilationLoaded = true;
    return {
      developmentRecipeReads: 1,
      developmentRecipeBytes: bytes.length,
      developmentRecipeRestoreMs: performance.now() - began,
    };
  }
  async prepareCompilationInputs(state) {
    if (state.compilationInputsPrepared) return {};
    const recipeWork = await this.loadCompilation(state);
    const task = await hydrateSourceTask(this.store, state.data.task, {
      onWork: (counts) => Object.assign(recipeWork, counts),
    });
    const { semanticKernel } = await import(pathToFileURL(state.data.kit).href);
    state.semanticKernel = semanticKernel;
    state.compilationTask = task === state.data.task ? task : immutable(task);
    state.compilationInputsPrepared = true;
    return recipeWork;
  }
  async prepareCompilation(state) {
    if (state.compilationPrepared) return {};
    const began = performance.now(),
      recipeWork = await this.prepareCompilationInputs(state);
    const syntaxPersistence = syntaxSessionStore(this.store.root, state.data.syntaxKey),
      work = {};
    const document = documentTaskLocation(state.data.task, { includeImages: false }).sourcePath;
    const reference = state.data.baseline?.syntax;
    const restored = await syntaxPersistence?.restore(state.session.inputs, document, {
      sourceDigest: state.reference.sourceDigest,
      reference,
      onWork: (delta) => Object.assign(work, delta),
    });
    let baseline,
      sourceBytes = 0;
    if (!restored) {
      const original = await this.store.get(state.data.source);
      if (!original || digest(original) !== state.reference.sourceDigest)
        throw Error("development baseline source is missing");
      sourceBytes = original.length;
      baseline = state.session.inputs.prepare(document, original.toString("utf8"));
    }
    state.compilationPrepared = true;
    return {
      ...recipeWork,
      ...work,
      developmentBaselineSourceBytes: sourceBytes,
      developmentBaselinePrepareMs: performance.now() - began,
      developmentBaselineSyntaxRetained: Number(state.session.inputs.entries.has(document)),
      ...Object.fromEntries(
        Object.entries(baseline?.counters ?? {})
          .filter(([, value]) => typeof value === "number")
          .map(([name, value]) => [
            "developmentBaselineSyntax" + name[0].toUpperCase() + name.slice(1),
            value,
          ]),
      ),
    };
  }
  async prepare(reference, { signal } = {}) {
    return this.withDocument(reference, signal, async (state) => {
      const capture = new InputSnapshot(state.inputRecords);
      const identity = await capture.hash(reference.sourcePath);
      if (state.summary?.sourceDigest === identity) {
        signal?.throwIfAborted();
        return { ...state.summary, reused: true, work: { developmentGenerationReused: 1 } };
      }
      if (
        !state.summary &&
        identity === reference.sourceDigest &&
        state.data.baseline?.articleDelivery &&
        !state.invalidatedBodies?.size
      ) {
        const result = await readDocumentArtifact(this.store, state.data.baseline.document, {
          sourceDigest: identity,
          commentReview: state.data.task.commentReview,
          references: false,
          signal,
        });
        const generation = digest("development-baseline/1:" + reference.body);
        state.draft = { status: "complete", generation, result };
        state.baselineGeneration = generation;
        state.inputRecords = capture.records;
        return (state.summary = {
          version: 1,
          sourcePath: reference.sourcePath,
          relative: reference.relative,
          sourceDigest: identity,
          status: "complete",
          generation,
          pending: [],
          pendingCount: 0,
          metadata: result.metadata,
          work: { documentBaselineMetadataOnly: 1 },
        });
      }
      const baselineWork = await this.prepareCompilation(state);
      const source = await capture.text(reference.sourcePath);
      if (digest(source) !== identity) throw Error("document source is not lossless UTF-8");
      // Measured work of this admission; reported, never used for decisions.
      const work = {};
      const options = documentTaskOptions(
        { ...state.data, task: state.compilationTask ?? state.data.task },
        {
          session: state.cache,
          semanticKernel: state.semanticKernel,
          source,
          developmentDraft: true,
          onWork: (value) => Object.assign(work, value),
        },
      );
      options.blockRegions = {
        ...options.blockRegions,
        invalidatedBodies: [...(state.invalidatedBodies ?? [])],
      };
      const result = await state.session.prepare(source, {
        ...options,
        signal,
        assertCurrentInput: () => signal?.throwIfAborted(),
      });
      signal?.throwIfAborted();
      if ((await capture.hash(reference.sourcePath)) !== identity)
        throw Error("document changed during draft admission");
      state.inputRecords = capture.records;
      state.draft = result;
      if (state.session.demandRuntime && state.baselineUnitReader) {
        state.baselineUnitReader.clear();
        state.baselineUnitReader = null;
      }
      const draftReference = result.result.draftDocument;
      return (state.summary = Object.defineProperty(
        {
          version: 1,
          sourcePath: reference.sourcePath,
          relative: reference.relative,
          sourceDigest: identity,
          status: result.status,
          generation: result.result.draftDocument?.generation ?? result.generation,
          pendingCount: draftReference?.pendingCount ?? 0,
          metadata: result.result.metadata,
          work: {
            ...baselineWork,
            ...work,
            ...result.work,
            developmentResidentCacheBytes: this.residency.bytes,
            developmentResidentCacheLimit: this.residency.maxBytes,
            developmentSyntaxCacheBytes: state.session.inputs.bytes,
          },
        },
        "pending",
        { get: () => draftReference?.pending ?? [] },
      ));
    });
  }
  find(generation) {
    const state = [...this.documents.values()].find(
      (s) => (s.draft?.result.draftDocument?.generation ?? s.draft?.generation) === generation,
    );
    if (!state)
      throw Object.assign(Error("development generation expired; request the current directory"), {
        code: "DEVELOPMENT_GENERATION_EXPIRED",
      });
    this.documents.delete(state.reference.sourcePath);
    this.documents.set(state.reference.sourcePath, state);
    return this.pinState(state);
  }
  async directory(generation, options = {}) {
    return this.withGeneration(generation, options.signal, async (state) => {
      const range = demandDirectoryRange(options);
      const reference = state.draft.result.draftDocument;
      if (!reference) {
        if (range.from)
          throw Object.assign(Error("complete document has no demand directory"), { statusCode: 400 });
        return {
          version: 2,
          generation,
          document: state.data.task.relative,
          status: "complete",
          range: { from: 0, to: 0, total: 0 },
          next: null,
          parts: [],
        };
      }
      const page = await state.session.demandRuntime.directory(reference, {
        ...range,
        signal: options.signal,
      });
      return { ...page, generation, document: state.data.task.relative };
    });
  }
  resourceFailure(state, error) {
    if (
      ["PREPARED_WEB_UNIT_INVALID", "SEMANTIC_BLOCK_INVALID"].includes(error.code) &&
      error.stage === "read" &&
      hash.test(error.unitBody ?? "")
    ) {
      (state.invalidatedBodies ??= new Set()).add(error.unitBody);
      state.summary = null;
    }
    throw error;
  }
  async demand(generation, inputs, options = {}) {
    return this.withGeneration(generation, options.signal, async (state) => {
      try {
        const produced = await state.session.demand(generation, inputs, options);
        for (const item of produced.results) {
          state.invalidatedBodies?.delete(item.result.block.body);
          state.invalidatedBodies?.delete(item.result.recoveryBody);
        }
        return produced;
      } catch (error) {
        return this.resourceFailure(state, error);
      }
    });
  }
  async complete(generation, options = {}) {
    return this.withGeneration(generation, options.signal, async (state) => {
      if (state.baselineGeneration === generation) {
        const ready = await this.project(generation, { signal: options.signal, purpose: "page" });
        for (const part of ready.result.semanticDocument.parts)
          if (part.kind === "block") await verifySemanticBlock(this.store, part, { signal: options.signal });
        // Authenticate all emitted closures through the same complete page demand.
        await this.render(generation, options);
        return ready;
      }
      try {
        return await state.session.complete(generation, options);
      } catch (error) {
        return this.resourceFailure(state, error);
      }
    });
  }
  async project(generation, { signal, purpose } = {}) {
    return this.withGeneration(generation, signal, async (state) => {
      const reference = state.draft.result.draftDocument;
      if (!reference) {
        signal?.throwIfAborted();
        if (state.baselineGeneration === generation && !state.baselineHydrated) {
          state.draft.result = await readDocumentArtifact(this.store, state.data.baseline.document, {
            sourceDigest: state.reference.sourceDigest,
            commentReview: state.data.task.commentReview,
            signal,
          });
          state.baselineHydrated = true;
        }
        return {
          status: "complete",
          generation: state.draft.generation,
          result: state.draft.result,
          preparedBlocks: new Map(),
        };
      }
      await this.demand(generation, reference.pending, { signal, includePending: false });
      return state.session.project(generation, { signal, purpose });
    });
  }
  async search(generation, { signal } = {}) {
    return this.withGeneration(generation, signal, async (state) => {
      if (state.rendered?.generation === generation) return state.rendered;
      const reference = state.draft.result.draftDocument;
      const demand = reference && (await state.session.demandRuntime.open(reference, { signal }));
      let ready, work, projection;
      if (demand?.pending.size) {
        const publicPlan = await projectDemandPublic(state.session.demandRuntime, demand, {
          signal,
          articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
        });
        ready = { result: state.draft.result };
        work = publicPlan.work;
        projection = publicPlan.projection;
        ready.result = {
          ...ready.result,
          symbols: {
            ...ready.result.symbols,
            outputs: { ...ready.result.symbols?.outputs, ...publicPlan.symbolOutputs },
          },
        };
      } else {
        ready = await this.project(generation, { signal, purpose: "search" });
        if (!ready.result.semanticDocument) return this.render(generation, { signal });
        work = { ...ready.work };
        const article = await prepareSemanticArticle(ready.result.semanticDocument, {
          cacheRoot: this.store.root,
          workers: 1,
          inline: true,
          purpose: "search",
          unitDelivery: true,
          unitReader: this.unitReader(state),
          preparedBlocks: ready.preparedBlocks,
          analysisKey: state.data.analysisKey,
          signal,
          articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
          onWork: (event) => Object.assign(work, event),
        });
        if (!article?.searchProjection) {
          // Cross-unit HTML5 repair still uses the one proven full-page boundary.
          return this.render(generation, { signal });
        }
        projection = article.searchProjection;
      }
      const page = projectStructuredSearchPage(projection, {
        relative: state.data.task.id,
        title: ready.result.metadata.title,
        version: generation,
        includeInSite: state.data.task.searchIncludeInSite !== false,
      });
      const search = await saveSearchProjection(this.store, page, state.data.task.id, {
        signal,
        onWork: (value) => Object.assign(work, value),
      });
      signal?.throwIfAborted();
      return {
        version: 1,
        status: "search-ready",
        versionKind: "accepted-document-generation",
        generation,
        relative: state.data.task.relative,
        collection: state.data.task.collection,
        search,
        requiredSymbols: ready.result.symbols?.outputs ?? {},
        work,
        outputs: {},
      };
    });
  }

  clearDeliveryPlans(state) {
    for (const reservation of state.deliveryPlanReservations?.values() ?? []) reservation.release();
    state.deliveryPlanReservations?.clear();
    state.deliveryPlans?.clear();
    state.publicBindings?.clear();
  }
  rememberDeliveryPlan(state, generation, plan) {
    if (!plan) return;
    const retained = (state.deliveryPlans ??= new Map());
    const reservations = (state.deliveryPlanReservations ??= new Map());
    reservations.get(generation)?.release();
    reservations.delete(generation);
    retained.delete(generation);
    const reservation = this.residency.claim(plan.charge, () => {
      retained.delete(generation);
      reservations.delete(generation);
    });
    if (!reservation) return;
    retained.set(generation, plan);
    reservations.set(generation, reservation);
    // Conservative charges intentionally count shared nodes twice. At most
    // two accepted generations stay available; eviction requires rebootstrap.
    let charge = [...retained.values()].reduce((sum, value) => sum + value.charge, 0);
    while (retained.size > 2 || charge > state.cacheBudget / 2) {
      const key = retained.keys().next().value;
      charge -= retained.get(key).charge;
      retained.delete(key);
      reservations.get(key)?.release();
      reservations.delete(key);
    }
  }
  async changes(generation, { from, signal, baselineGeneration } = {}) {
    if (!hash.test(from ?? ""))
      throw Object.assign(Error("invalid unit delta base generation"), { statusCode: 400 });
    return this.withGeneration(generation, signal, async (state) => {
      let before = state.deliveryPlans?.get(from);
      const baselineWork = {};
      if (!before && from === baselineGeneration && state.data.baseline?.document) {
        const document = await readDocumentArtifact(this.store, state.data.baseline.document, {
          sourceDigest: state.reference.sourceDigest,
          commentReview: state.data.task.commentReview,
          signal,
          onWork: (event) => Object.assign(baselineWork, event),
        });
        signal?.throwIfAborted();
        if (!document.semanticDocument)
          return { eligible: false, reason: "semantic-plan-unavailable", from, to: generation };
        let original;
        try {
          original = await prepareSemanticArticle(document.semanticDocument, {
            cacheRoot: this.store.root,
            workers: 1,
            inline: true,
            purpose: "plan",
            unitDelivery: true,
            unitReader: this.unitReader(state),
            analysisKey: state.data.analysisKey,
            signal,
            articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
            onWork: (event) => Object.assign(baselineWork, event),
          });
        } catch (error) {
          if (error.code !== "UNIT_DELIVERY_BOUNDARY_REQUIRED") throw error;
          return {
            eligible: false,
            reason: "container-boundary",
            from,
            to: generation,
            baselineRestoration: baselineWork,
          };
        }
        before = articleDeliveryPlanOf(original);
        this.find(generation);
        this.rememberDeliveryPlan(state, from, before);
      }
      if (!before)
        return {
          eligible: false,
          reason: "plan-unavailable",
          from,
          to: generation,
          baselineRestoration: baselineWork,
        };
      let ready, after;
      const work = {},
        baselineRestoration = baselineWork;
      const reference = state.draft.result.draftDocument;
      if (reference) {
        const runtime = state.session.demandRuntime,
          demand = await runtime.open(reference, { signal });
        const binding = (state.publicBindings ??= new PublicArticleBindingState()),
          references = binding.references(before.root);
        const publicPlan = await projectDemandPublic(runtime, demand, {
          signal,
          lookupReference: references.lookup,
          articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
        });
        Object.assign(work, publicPlan.work, references.work);
        if (!publicPlan.plan)
          return {
            eligible: false,
            reason: "container-boundary",
            from,
            to: generation,
            work,
            baselineRestoration,
          };
        const trial = binding.begin(before.root, publicPlan.plan.root);
        const promotions = new Map();
        for (let offset = 0; offset < trial.pending.length; offset += 64) {
          const produced = await this.units(generation, trial.pending.slice(offset, offset + 64), { signal });
          for (const [ordinal, unit] of promotedUnits.get(produced) ?? []) promotions.set(ordinal, unit);
          for (const [name, value] of Object.entries(produced.work ?? {}))
            if (typeof value === "number") work[name] = (work[name] ?? 0) + value;
        }
        const bound = trial.finish(promotions),
          plan = publicPlan.plan;
        after = captureArticleDeliveryPlan(
          bound.root,
          plan.projection,
          plan.paletteHtml,
          plan.boundary,
          plan.source,
          plan.slots,
        );
        if (!after) throw Error("accepted public Web bindings did not form a native delivery plan");
        signal?.throwIfAborted();
        this.find(generation);
        bound.commit();
        Object.assign(work, trial.work);
        ready = {
          result: {
            ...state.draft.result,
            symbols: {
              ...state.draft.result.symbols,
              outputs: { ...state.draft.result.symbols?.outputs, ...publicPlan.symbolOutputs },
            },
          },
        };
      } else {
        ready = await this.project(generation, { signal, purpose: "search" });
        if (!ready.result.semanticDocument)
          return { eligible: false, reason: "semantic-plan-unavailable", from, to: generation };
        Object.assign(work, ready.work);
        try {
          const article = await prepareSemanticArticle(ready.result.semanticDocument, {
            cacheRoot: this.store.root,
            workers: 1,
            inline: true,
            purpose: "plan",
            unitDelivery: true,
            unitReader: this.unitReader(state),
            preparedBlocks: ready.preparedBlocks,
            analysisKey: state.data.analysisKey,
            signal,
            articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
            onWork: (event) => Object.assign(work, event),
          });
          after = articleDeliveryPlanOf(article);
        } catch (error) {
          if (error.code !== "UNIT_DELIVERY_BOUNDARY_REQUIRED") throw error;
          return { eligible: false, reason: "container-boundary", from, to: generation, work };
        }
      }
      signal?.throwIfAborted();
      this.find(generation);
      const delta = articleDeliveryDelta(before, after, { onWork: (event) => Object.assign(work, event) });
      this.rememberDeliveryPlan(state, generation, after);
      if (!delta.eligible) return { ...delta, from, to: generation, work, baselineRestoration };
      const selected = {
        units: [],
        outputs: {},
        requiredSymbols: ready.result.symbols?.outputs ?? {},
        paletteHtml: after.paletteHtml,
        sections: after.projection.sections,
      };
      const deliveryWork = {};
      for (let offset = 0; offset < delta.ordinals.length; offset += 64) {
        const produced = await this.units(generation, delta.ordinals.slice(offset, offset + 64), { signal });
        selected.units.push(...produced.units);
        Object.assign(selected.outputs, produced.outputs);
        for (const [name, value] of Object.entries(produced.work ?? {}))
          if (typeof value === "number") deliveryWork[name] = (deliveryWork[name] ?? 0) + value;
      }
      const old =
        !delta.structure && delta.ordinals.length
          ? selectUnitDeliveries(before.root, before.projection, delta.ordinals).selectedUnits
          : [];
      let outlineHtml;
      if (delta.structure) {
        const { renderDocumentOutline } = await import(pathToFileURL(state.data.kit));
        const outline = produceTocPayload(renderDocumentOutline(ready.result, state.data.task.navigation), {
          inline: true,
        });
        outlineHtml = outline.html;
        for (const [file, bytes] of outline.payloads ?? [])
          selected.outputs[path.posix.join(path.posix.dirname(state.data.task.relative), file)] =
            await this.store.put(bytes);
      }
      signal?.throwIfAborted();
      this.find(generation);
      return {
        version: 1,
        status: "unit-changes-ready",
        scope: "body-and-page-search",
        eligible: true,
        from,
        to: generation,
        relative: state.data.task.relative,
        changes: delta.structure
          ? []
          : selected.units.map((unit, index) => ({ ...unit, beforeHtml: old[index].html })),
        ...(delta.structure ? { structure: delta.structure, outlineHtml } : {}),
        search: delta.search,
        sections: selected.sections,
        paletteHtml: selected.paletteHtml,
        sourceDigest: ready.result.metadata.sourceManifest.sha256,
        outputs: selected.outputs,
        requiredSymbols: selected.requiredSymbols,
        // This is not an atomic reader patch until reading and other document
        // consumers certify their matching generation. Never label it as one.
        reading: "not-produced",
        work,
        baselineRestoration,
        deliveryWork,
      };
    });
  }
  async units(generation, selection, { signal } = {}) {
    const selectedUnits = validateUnitSelection(selection);
    return this.withGeneration(generation, signal, async (state) => {
      if (state.baselineGeneration === generation)
        return this.baselineUnits(state, generation, selectedUnits, { signal });
      const acceptedPlan = state.deliveryPlans?.get(generation);
      if (acceptedPlan) return this.plannedUnits(state, generation, acceptedPlan, selectedUnits, { signal });
      const reference = state.draft.result.draftDocument;
      if (reference) {
        const demand = await state.session.demandRuntime.open(reference, { signal });
        if (demand.pending.size)
          return this.pendingUnits(state, generation, demand, selectedUnits, { signal });
      }
      const ready = await this.project(generation, { signal, purpose: "search" });
      if (!ready.result.semanticDocument)
        throw Object.assign(Error("document has no independent unit delivery"), {
          code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
          statusCode: 409,
        });
      const work = { ...ready.work };
      const article = await prepareSemanticArticle(ready.result.semanticDocument, {
        cacheRoot: this.store.root,
        workers: 1,
        inline: true,
        purpose: "units",
        selectedUnits,
        unitDelivery: true,
        unitReader: this.unitReader(state),
        preparedBlocks: ready.preparedBlocks,
        analysisKey: state.data.analysisKey,
        signal,
        articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
        onWork: (event) => Object.assign(work, event),
      });
      const outputs = {};
      for (const [file, ticket] of article.payloads) {
        signal?.throwIfAborted();
        const resource = await unitDeliveryResource(ticket);
        if (!resource) throw Error("selected unit resource is not authenticated");
        outputs[path.posix.join(path.posix.dirname(state.data.task.relative), file)] = resource.body;
      }
      signal?.throwIfAborted();
      if (this.find(generation) !== state) throw Error("unit demand changed document session");
      this.rememberDeliveryPlan(state, generation, articleDeliveryPlanOf(article));
      return {
        version: 1,
        status: "units-ready",
        scope: article.scope,
        generation,
        relative: state.data.task.relative,
        collection: state.data.task.collection,
        totalUnits: article.totalUnits,
        units: article.selectedUnits,
        sections: article.sections,
        paletteHtml: article.paletteHtml,
        requiredSymbols: ready.result.symbols?.outputs ?? {},
        outputs,
        work,
      };
    });
  }
  async plannedUnits(state, generation, plan, selection, { signal } = {}) {
    const selected = selectUnitDeliveries(plan.root, plan.projection, selection),
      outputs = {},
      work = { unitDemandReferenceUnits: 0 };
    const promotions = new Map(),
      reader = this.unitReader(state);
    for (const row of selected.selectedUnits) {
      signal?.throwIfAborted();
      const entry = preparedArticleUnitAt(plan.root, row.ordinal);
      const unit = await readSemanticPageUnit(entry.block, row.reference, {
        cacheRoot: this.store.root,
        store: this.store,
        unitReader: reader,
        deliveryReader: reader.deliveryReader,
        signal,
        workers: 1,
        inline: true,
        analysisKey: state.data.analysisKey,
        purpose: "page",
      });
      if (
        unit.reference?.digest !== row.reference.digest ||
        unit.reference.delivery !== row.reference.delivery
      )
        throw Error("selected Web reference changed after public acceptance");
      promotions.set(row.ordinal, { ...unit, semanticBlock: entry.block });
      for (const resource of row.resources) {
        const authenticated = await unitDeliveryResource(unit.resource(resource.body));
        if (!authenticated || authenticated.bytes !== resource.bytes)
          throw Error("selected Web resource differs from its accepted binding");
        outputs[path.posix.join(path.posix.dirname(state.data.task.relative), resource.file)] =
          authenticated.body;
      }
      for (const [name, value] of Object.entries(unit.work ?? {}))
        if (typeof value === "number") work[name] = (work[name] ?? 0) + value;
      work.unitDemandReferenceUnits++;
    }
    signal?.throwIfAborted();
    this.find(generation);
    const result = {
      version: 1,
      status: "units-ready",
      scope: "selected-units",
      generation,
      relative: state.data.task.relative,
      collection: state.data.task.collection,
      totalUnits: selected.totalUnits,
      units: selected.selectedUnits,
      sections: plan.projection.sections,
      paletteHtml: plan.paletteHtml,
      requiredSymbols: { ...state.draft.result.symbols?.outputs, ...plan.root.symbolOutputs },
      outputs,
      work,
    };
    promotedUnits.set(result, promotions);
    return result;
  }
  async baselineUnits(state, generation, selection, { signal } = {}) {
    const baseline = state.data.baseline,
      identity = {
        document: state.reference.sourcePath,
        sourceDigest: state.reference.sourceDigest,
        implementation: state.data.articleKey ?? state.data.pageKey,
        analysisKey: state.data.analysisKey,
        artifact: baseline.document,
      };
    const unitReader = this.unitReader(state);
    const before = { ...state.baselineDirectory?.work };
    let article;
    const select = () =>
      selectStoredUnitDeliveries(this.store, state.baselineDirectory, selection, {
        signal,
        unitReader,
        analysisKey: state.data.analysisKey,
      });
    try {
      state.baselineDirectory ??= await openArticleDeliveryPlan(
        this.store,
        baseline.articleDelivery,
        identity,
        { signal, maxBytes: Math.min(2 * 2 ** 20, Math.floor(state.cacheBudget / 64)) },
      );
      article = await select();
    } catch (error) {
      if (error.code !== "ARTICLE_DELIVERY_PLAN_INVALID") throw error;
      // Rebuild the derived directory with the ordinary canonical producer.
      const ready = await this.project(generation, { signal, purpose: "search" });
      const restored = await prepareSemanticArticle(ready.result.semanticDocument, {
        cacheRoot: this.store.root,
        workers: 1,
        inline: true,
        purpose: "plan",
        unitDelivery: true,
        analysisKey: state.data.analysisKey,
        signal,
        unitReader,
        articleState: new UnitArticleState(),
      });
      const repaired = await saveArticleDeliveryPlan(this.store, articleDeliveryPlanOf(restored), identity, {
        signal,
      });
      if (repaired?.body !== baseline.articleDelivery.body)
        throw Error("repaired article delivery directory changed identity", { cause: error });
      state.baselineDirectory = await openArticleDeliveryPlan(this.store, repaired, identity, { signal });
      article = await select();
    }
    const outputs = {};
    for (const [file, ticket] of article.payloads) {
      const resource = await unitDeliveryResource(ticket);
      if (!resource) throw Error("selected baseline resource is not authenticated");
      outputs[path.posix.join(path.posix.dirname(state.data.task.relative), file)] = resource.body;
    }
    signal?.throwIfAborted();
    this.find(generation);
    return {
      version: 1,
      status: "units-ready",
      scope: article.scope,
      generation,
      relative: state.data.task.relative,
      collection: state.data.task.collection,
      totalUnits: article.totalUnits,
      units: article.selectedUnits,
      sections: article.sections,
      paletteHtml: article.paletteHtml,
      requiredSymbols: state.draft.result.symbols?.outputs ?? {},
      outputs,
      work: {
        ...article.work,
        ...Object.fromEntries(
          Object.entries(state.baselineDirectory.work).map(([key, value]) => [
            key,
            value - (before[key] ?? 0),
          ]),
        ),
      },
    };
  }

  async pendingUnits(state, generation, demand, selectedUnits, { signal }) {
    const runtime = state.session.demandRuntime;
    validateUnitSelection(selectedUnits, demand.planDirectory.count);
    const parts = new Map();
    for (const ordinal of selectedUnits) {
      const [row] = await demand.planDirectory.range(ordinal, ordinal + 1, { signal });
      parts.set(ordinal, row.part);
    }
    const inputs = [];
    for (const ordinal of selectedUnits) {
      const part = parts.get(ordinal);
      if (part.kind === "literal")
        throw Object.assign(Error("selected occurrence is a container, not a closed unit"), {
          code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
          statusCode: 409,
        });
      if (part.kind === "pending") inputs.push(part.input);
    }
    const requested = new Set(inputs.filter((input) => !demand.results.has(input))).size;
    await this.demand(generation, inputs, { signal, includePending: false });
    const plan = await projectDemandPublic(runtime, demand, {
      signal,
      articleState: ((state.pageState ??= {}).unitArticle ??= new UnitArticleState()),
    });
    const units = [],
      outputs = {},
      promotions = new Map(),
      work = { ...plan.work, unitDemandPromotions: 0, unitDemandWebUnitsRequested: requested };
    for (const ordinal of selectedUnits) {
      signal?.throwIfAborted();
      const part = parts.get(ordinal),
        result = part.kind === "ready" ? part.result : demand.results.get(part.input).result;
      const unit = await readSemanticPageUnit(result.block, result.semanticPage, {
        cacheRoot: this.store.root,
        store: this.store,
        unitReader: runtime.reader,
        deliveryReader: runtime.reader.deliveryReader,
        signal,
        purpose: "page",
        workers: 1,
        inline: true,
        analysisKey: state.data.analysisKey,
      });
      promotions.set(ordinal, { ...unit, semanticBlock: result.block });
      const placement = plan.placements.get(ordinal);
      if (
        !unit ||
        unit.reference.digest !== placement.digest ||
        !unitOwnerBindingsAvailable(unit.delivery, placement.edits) ||
        unit.delivery.parts.filter((row) => row.kind === "shard").length !== placement.shards
      )
        throw Error("selected delivery differs from public text/placement facts");
      const resources = [];
      const placed = placeUnitDelivery(unit.delivery, {
        edits: placement.edits,
        firstShard: placement.firstShard,
        emitReference: (body, bytes, kind) => {
          const file = kind + "/" + body + ".bin";
          resources.push({ file, body, bytes });
          return file;
        },
      });
      for (const resource of resources) {
        const authenticated = await unitDeliveryResource(unit.resource(resource.body));
        if (!authenticated) throw Error("selected range resource is not authenticated");
        outputs[path.posix.join(path.posix.dirname(state.data.task.relative), resource.file)] =
          authenticated.body;
      }
      units.push({
        ordinal,
        htmlOffset: placement.htmlOffset,
        firstShard: placement.firstShard,
        html: placed.html,
        shards: placed.shards,
        resources,
        search: placement.search(),
      });
      work.unitDemandPromotions++;
    }
    signal?.throwIfAborted();
    this.find(generation);
    const result = {
      version: 1,
      status: "units-ready",
      scope: "selected-units",
      generation,
      relative: state.data.task.relative,
      collection: state.data.task.collection,
      totalUnits: plan.totalUnits,
      units,
      sections: plan.projection.sections,
      paletteHtml: plan.paletteHtml,
      requiredSymbols: { ...state.draft.result.symbols?.outputs, ...plan.symbolOutputs },
      outputs,
      work,
    };
    promotedUnits.set(result, promotions);
    return result;
  }

  async render(generation, { signal } = {}) {
    return this.withGeneration(generation, signal, async (state) => {
      await this.loadCompilation(state);
      // Request a page view, not a complete semantic-document receipt. The
      // ordinary page producer authenticates every resource it actually emits.
      // Formal/portable delivery still calls complete() and its stricter closure.
      const baseline = state.baselineGeneration === generation ? state.data.baseline : null;
      let ready = baseline
        ? {
            result: await readDocumentArtifact(this.store, baseline.document, {
              sourceDigest: state.reference.sourceDigest,
              commentReview: state.data.task.commentReview,
              references: false,
              signal,
            }),
            work: {},
            preparedBlocks: new Map(),
          }
        : await this.project(generation, { signal, purpose: "page" });
      const work = { ...ready.work };
      const compiled = {
        digest:
          baseline?.document ??
          digest(JSON.stringify(["development-page-projection/1", state.body, generation])),
        // Only an accepted baseline owns a complete DocumentArtifact. Edited
        // development projections retain their existing live article path.
        documentArtifact: baseline?.document ?? null,
        value: ready.result,
        consumeReferences: async () => {
          if (baseline) {
            ready = await this.project(generation, { signal, purpose: "page" });
            Object.assign(work, ready.work);
          }
          return { ...ready.result };
        },
      };
      const data = {
        ...state.data,
        incrementalSyntax: true,
        executionPasses: { semanticIR: true, blockPage: true },
        resourcePlan: { profile: "speed", retainedLargeWorkerBytes: 1024 * 2 ** 20 },
        materializeOutput: false,
        task: {
          ...state.data.task,
          blockWorkers: 0,
          memoryBytes: 128 * 2 ** 20,
          output: path.join(this.store.root, "development-pages", state.data.task.relative),
          ...(baseline?.pageTemplate
            ? {
                previousPage: {
                  pageTemplate: baseline.pageTemplate,
                  articleDelivery: baseline.articleDelivery,
                  documentArtifact: baseline.document,
                },
              }
            : {}),
        },
      };
      // This host owns the existing partial 1GiB page budget, independently of
      // the batch worker policy and its complete resource grant.
      data.retainPage = Boolean(
        data.incrementalSyntax && data.task.memoryBytes <= data.resourcePlan.retainedLargeWorkerBytes,
      );
      data.retainSearchProjection = Boolean(
        data.retainPage && data.task.pipeline === "document" && data.task.collection,
      );
      const { page, currentArticleDeliveryPlan } = await renderDocumentPage({
        contentTransport: contentPageTransport,
        data,
        signal,
        session: state.cache,
        compiled,
        syntax: work,
        preparedSemanticBlocks: ready.preparedBlocks,
        state: Object.assign((state.pageState ??= {}), { unitReader: this.unitReader(state) }),
      });
      signal?.throwIfAborted();
      this.find(generation);
      this.rememberDeliveryPlan(state, generation, currentArticleDeliveryPlan);
      Object.assign(work, page.pageTimings);
      return (state.rendered = {
        version: 1,
        status: "page-ready",
        generation,
        relative: state.data.task.relative,
        collection: state.data.task.collection,
        search: page.search,
        requiredSymbols: ready.result.symbols?.outputs ?? {},
        work,
        outputs: Object.fromEntries(
          Object.entries(page.outputs).map(([name, body]) => [
            path.posix.join(path.posix.dirname(state.data.task.relative), name),
            body,
          ]),
        ),
      });
    });
  }
  async reclaimIdle({ resize }) {
    if (this.closed || this.activeOperations || this.resourceTransition) return false;
    const transition = (async () => {
      const entries = [...this.documents.entries()];
      const retired = entries.slice(0, -1);
      for (const [key] of retired) this.documents.delete(key);
      for (const [, state] of entries) {
        state.pageState?.unitArticle?.clear();
        state.pageState = null;
        state.rendered = null;
        this.clearDeliveryPlans(state);
        state.baselineDirectory = null;
        state.baselineUnitReader?.clear();
      }
      await Promise.all(retired.map(([, state]) => state.session.close()));
      const lease = await this.hostLeasePromise;
      const target = Math.min(lease.bytes, Math.ceil(Math.max(64 * 2 ** 20, this.residency.bytes) * 1.25));
      await resize(target);
      this.memoryBytes = Math.floor(target * 0.8);
      if (!this.residency.resize(this.memoryBytes))
        throw Error("active resident cache during idle reclamation");
      this.maxDocuments = Math.max(
        1,
        Math.min(this.configuredMaxDocuments, Math.floor(this.memoryBytes / this.perDocumentBytes)),
      );
      return true;
    })();
    this.resourceTransition = transition;
    try {
      return await transition;
    } finally {
      if (this.resourceTransition === transition) this.resourceTransition = null;
    }
  }
  async close() {
    this.closed = true;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
    await this.resourceTransition?.catch(() => {});
    while (this.activeOperations > 0) await new Promise((resolve) => this.idleWaiters.add(resolve));
    await this.openTail;
    this.opening.clear();
    this.openTail = Promise.resolve();
    const closed = await Promise.allSettled([...this.documents.values()].map((s) => s.session.close()));
    for (const state of this.documents.values()) {
      state.pageState?.unitArticle?.clear();
      this.clearDeliveryPlans(state);
      state.baselineUnitReader?.clear();
    }
    this.documents.clear();
    await (await this.hostLeasePromise)?.release();
    const failed = closed.filter((r) => r.status === "rejected");
    if (failed.length)
      throw new AggregateError(
        failed.map((r) => r.reason),
        "development document shutdown failed",
      );
  }
}
