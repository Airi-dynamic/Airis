import { captureCompileOptions, deriveCompileOptions } from "../execution/compile-request.mjs";
import { compileDocument } from "./document.mjs";
import { SyntaxCache } from "./syntax/syntax-cache.mjs";
import { DocumentUnitState } from "../article/units/document-unit-state.mjs";
import { RegionDemandRuntime } from "./page/region-demand.mjs";
import { documentInput, readDocumentInput } from "./input/document-input.mjs";

/** An editor owns this bounded session, not the compiler's global process.
 * The accepted generation changes only after full admission and lowering.
 * Filesystem watchers may continue submitting full text without edit claims. */
export class DocumentCompilerSession {
  constructor(cacheOptions, { demandReader } = {}) {
    this.inputs = new SyntaxCache({
      ...cacheOptions,
      onEvict: (document) => {
        this.unitStates.get(document)?.releaseForDemand();
        this.unitStates.delete(document);
      },
    });
    this.unitStates = new Map();
    this.demandReader = demandReader;
    this.drafts = new Map();
    this.currentDrafts = new Map();
    this.closed = false;
    this.demandRuntime = null;
  }
  /** Borrow references from this session's actual accepted contribution root.
   * The unit state checks source identity, occurrence, engine and analysis key;
   * plain/restored flags cannot grant this producer reuse. Body/resources are
   * still authenticated by the ordinary delivery reader. */
  preparedBlocks(document, analysisKey) {
    if (this.closed) throw Error("document compiler session is closed");
    for (const state of this.unitStates.values()) {
      const blocks = state.preparedBlocks(document, analysisKey);
      if (blocks)
        return Object.freeze({
          get: (...args) => (this.closed ? undefined : blocks.get(...args)),
        });
    }
    return undefined;
  }
  restoreUnitBaseline(document, baseline) {
    const syntax = this.inputs.entries.get(document)?.session.current;
    const state = this.unitStates.get(document) ?? new DocumentUnitState();
    const restored = state.restoreBaseline({ ...baseline, syntax });
    if (restored) this.unitStates.set(document, state);
    return restored;
  }
  async compile(input, options = {}, { onTransientPreparedBlocks } = {}) {
    if (options.blockRegions?.developmentDraft)
      throw Error("use prepare() for a pending development generation");
    return this.run(input, options, false, onTransientPreparedBlocks);
  }
  /** Admission accepts an input generation; it does not certify a complete
   * build. Only complete() can turn a pending recipe into a delivery document. */
  async prepare(input, options = {}) {
    if (!options.blockRegions?.cacheRoot || !options.blockRegions?.analysisKey)
      throw Error("development preparation requires the normal region producer and analysis identities");
    return this.run(
      input,
      {
        ...options,
        blockRegions: {
          ...options.blockRegions,
          semanticIR: true,
          semanticPage: true,
          developmentDraft: true,
        },
      },
      true,
    );
  }
  async run(input, options, defer, onTransientPreparedBlocks) {
    if (this.closed) throw Error("document compiler session is closed");
    input = typeof input === "string" ? input : structuredClone(input);
    options = deriveCompileOptions(captureCompileOptions(options), {
      ...(options.edits ? { edits: structuredClone(options.edits) } : {}),
      ...(options.blockRegions ? { blockRegions: { ...options.blockRegions } } : {}),
    });
    options.signal?.throwIfAborted();
    const document = options.syntaxDocument ?? options.sourcePath ?? "<input>";
    const evidence =
      typeof input === "string"
        ? documentInput(input, { evidence: options.inputEvidence, onWork: options.onWork })
        : undefined;
    if (!options.force)
      await options.syntaxPersistence?.restore(this.inputs, document, {
        sourceDigest:
          options.syntaxBaseDigest ??
          (typeof input === "string" ? readDocumentInput(evidence, input).digest : input.baseGeneration),
        signal: options.signal,
        onWork: options.onWork,
      });
    const trial = this.inputs.begin(document, input, {
      force: options.force,
      edits: options.edits,
      editBaseGeneration: options.editBaseGeneration,
      inputEvidence: evidence,
      onWork: options.onWork,
    });
    let accepted = false;
    try {
      const acceptDemandDirectory = async (publish) => {
        const current = () => this.inputs.entries.get(document)?.generation === trial.generation;
        if (!current()) return;
        return publish(() => {
          options.assertCurrentInput?.();
          if (!current()) throw new DOMException("superseded draft directory", "AbortError");
        });
      };
      const unitState = (this.unitStates.get(document) ?? new DocumentUnitState()).fork();
      const result = await compileDocument(
        trial.source,
        deriveCompileOptions(options, {
          syntax: trial.snapshot ?? undefined,
          inputEvidence: trial.inputEvidence,
          documentUnitState: unitState,
          ...(defer ? { blockRegions: { ...options.blockRegions, acceptDemandDirectory } } : {}),
        }),
      );
      options.signal?.throwIfAborted();
      options.assertCurrentInput?.();
      if (result.draftDocument && !defer)
        throw Object.assign(Error("pending development document"), {
          code: "DEVELOPMENT_DELIVERY_INCOMPLETE",
        });
      if (result.draftDocument) {
        const root = options.blockRegions.cacheRoot;
        if (this.demandRuntime && this.demandRuntime.store.root !== root)
          throw Error("an editing session cannot change its content store");
        this.demandRuntime ??= new RegionDemandRuntime({
          cacheRoot: root,
          workers: options.blockRegions.workers ?? 1,
          inline: options.blockRegions.inline ?? false,
          readerBudget: this.demandReader,
        });
      }
      await options.syntaxPersistence?.persist(trial, {
        signal: options.signal,
        onWork: options.onWork,
        assertCurrent: options.assertCurrentInput,
      });
      options.signal?.throwIfAborted();
      options.assertCurrentInput?.();
      await unitState.publish();
      trial.commit();
      accepted = true;
      unitState.accept();
      if (result.draftDocument && !this.inputs.entries.has(document)) unitState.releaseForDemand();
      this.unitStates.set(document, unitState);
      for (const key of this.unitStates.keys())
        if (!this.inputs.entries.has(key)) this.unitStates.delete(key);
      const publicDocument = options.sourcePath ?? "<input>";
      const previousDraft = this.drafts.get(this.currentDrafts.get(publicDocument));
      if (previousDraft) delete previousDraft.unitState;
      this.currentDrafts.delete(publicDocument);
      if (result.draftDocument) {
        this.drafts.set(result.draftDocument.generation, { result, generation: trial.generation, unitState });
        this.currentDrafts.set(publicDocument, result.draftDocument.generation);
        while (this.drafts.size > 8) {
          const oldest = this.drafts.keys().next().value;
          await this.demandRuntime.release(oldest);
          const retired = this.drafts.get(oldest);
          if (this.currentDrafts.get(retired.result.draftDocument.document) === oldest)
            this.currentDrafts.delete(retired.result.draftDocument.document);
          this.drafts.delete(oldest);
        }
      }
      // Editor cache admission does not limit this invocation's production
      // handoff. A consumer can capture its verified references before the
      // non-retained unit state is released, without raising memo budgets.
      if (!this.inputs.entries.has(document) && onTransientPreparedBlocks) {
        await onTransientPreparedBlocks(
          result.semanticDocument,
          unitState.preparedBlocks(result.semanticDocument, options.blockRegions?.analysisKey),
        );
        options.signal?.throwIfAborted();
        options.assertCurrentInput?.();
      }
      return {
        result,
        generation: trial.generation,
        work: { ...trial.counters },
        ...(defer ? { status: result.draftDocument ? "pending" : "complete" } : {}),
      };
    } finally {
      if (!accepted) trial.discard();
    }
  }
  async demand(generation, inputs, options = {}) {
    if (this.closed) throw Error("document compiler session is closed");
    const draft = this.drafts.get(generation);
    if (!draft) throw Error("unknown or expired development generation");
    const produced = await this.demandRuntime.demand(draft.result.draftDocument, inputs, options);
    const current = this.currentDrafts.get(draft.result.draftDocument.document) === generation;
    const planWork = current
      ? await draft.unitState?.recordDemandResults(draft.result.draftDocument, produced.results, {
          ...options,
          demandOccurrences: (input) =>
            this.demandRuntime.occurrences(draft.result.draftDocument, input, options),
          assertCurrent: () => {
            options.assertCurrent?.();
            if (this.closed || this.currentDrafts.get(draft.result.draftDocument.document) !== generation)
              throw new DOMException("superseded model demand", "AbortError");
          },
        })
      : undefined;
    if (planWork) produced.directoryWork = { ...produced.directoryWork, ...planWork };
    return produced;
  }
  async project(generation, options = {}) {
    const draft = this.drafts.get(generation);
    if (!draft) throw Error("unknown or expired development generation");
    const projected = await this.demandRuntime.project(draft.result.draftDocument, options);
    return {
      status: "projection-ready",
      generation: draft.generation,
      work: projected.work,
      // Keep draftDocument: even a fully searchable generation must be rejected
      // by the complete-document cache until its delivery closure is verified.
      result: {
        ...draft.result,
        semanticDocument: projected.semanticDocument,
        ...(draft.result.symbols
          ? {
              symbols: {
                ...draft.result.symbols,
                outputs: { ...draft.result.symbols.outputs, ...projected.symbolOutputs },
              },
            }
          : {}),
      },
      preparedBlocks: projected.preparedBlocks,
    };
  }
  async complete(generation, options = {}) {
    const draft = this.drafts.get(generation);
    if (!draft) throw Error("unknown or expired development generation");
    const { draftDocument, ...result } = draft.result;
    const ready = await this.demandRuntime.complete(draftDocument, options);
    return {
      status: "complete",
      generation: draft.generation,
      work: ready.work,
      result: {
        ...result,
        semanticDocument: ready.semanticDocument,
        ...(result.symbols
          ? { symbols: { ...result.symbols, outputs: { ...result.symbols.outputs, ...ready.symbolOutputs } } }
          : {}),
      },
      preparedBlocks: ready.preparedBlocks,
    };
  }
  async close() {
    this.closed = true;
    await this.demandRuntime?.close();
    this.drafts.clear();
    this.currentDrafts.clear();
    this.inputs.clear();
    this.unitStates.clear();
  }
}
