import { PendingDemandInputs } from "../../article/demand/demand-input-index.mjs";
import { DemandSemanticProjection } from "../../article/demand/demand-semantic-projection.mjs";
import { observe } from "../../execution/observed-jobs.mjs";
import { serialize, deserialize } from "node:v8";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../../storage/storage-access.mjs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { WorkBudget } from "../../execution/work-budget.mjs";
import { openDemandPlan, isCapturedDemandPlan } from "../../article/demand/demand-plan-store.mjs";
import { demandDirectoryRange, demandDirectoryRows } from "../../article/demand/demand-directory.mjs";
import {
  validatePlan,
  demandProgress,
  demandCompletion,
  clearDemandCompletion,
  clearDemandBindings,
} from "../../article/demand/demand-plan.mjs";
import { demandPosition, positionDemandPart } from "../../article/demand/demand-contributions.mjs";
import { nativeUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { PreparedUnitReader } from "../../article/units/prepared-unit-reader.mjs";
import { renderBlockRegions } from "../../article/blocks/block-render-pool.mjs";
import { isSemanticDocument, semanticBlockInputKey } from "../../semantic/blocks/semantic-block-ir.mjs";
import { verifySemanticBlock } from "../../semantic/blocks/semantic-block-proof.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { readSearchUnitFacts } from "../../search/projection/search-unit-facts.mjs";
const HASH = /^[a-f0-9]{64}$/u;
const invalid = (message) => Object.assign(Error(message), { code: "DEVELOPMENT_DEMAND_INVALID" });
const pending = () =>
  Object.assign(Error("pending development units are not a complete document"), {
    code: "DEVELOPMENT_DELIVERY_INCOMPLETE",
  });

/** Demand changes scheduling, not the producer. Results use the existing block
 * executor, CAS and prepared Web contract. Failed attempts are not retained as
 * promises or converted into empty successful units. */
export class RegionDemandRuntime {
  semanticProjection = new DemandSemanticProjection();
  constructor({
    cacheRoot,
    workers = 1,
    inline = false,
    execute = renderBlockRegions,
    memoryBytes = workers * 256 * 2 ** 20,
    maxGenerations = 8,
    readerBudget,
  } = {}) {
    this.store = new ContentStore(cacheRoot);
    this.workers = workers;
    this.inline = inline;
    this.execute = execute;
    this.generations = new Map();
    this.closed = false;
    this.budget = new WorkBudget({ workers, memoryBytes });
    this.reader = new PreparedUnitReader(this.store, readerBudget);
    if (!Number.isSafeInteger(maxGenerations) || maxGenerations < 1)
      throw invalid("invalid generation budget");
    this.maxGenerations = maxGenerations;
  }
  async open(reference, { signal } = {}) {
    if (this.closed) throw invalid("demand runtime is closed");
    if (
      reference?.kind !== "development-demand" ||
      reference.version !== 1 ||
      !HASH.test(reference.body) ||
      reference.generation !== reference.body
    )
      throw invalid("invalid draft reference");
    signal?.throwIfAborted();
    let state = this.generations.get(reference.generation);
    if (state) {
      if (
        state.reference.document !== reference.document ||
        state.reference.sourceDigest !== reference.sourceDigest
      )
        throw invalid("conflicting draft reference");
      return state;
    }
    const bytes = await this.store.get(reference.body);
    if (!bytes) throw invalid("missing draft recipe");
    const directory = await openDemandPlan(this.store, reference, bytes, {
      signal,
      maxBytes: Math.min(2 * 2 ** 20, Math.floor(this.reader.deliveryReader.maxBytes / 64)),
    });
    const value = directory.value;
    if (directory.materialized && !isCapturedDemandPlan(reference, value))
      immutable(validatePlan(value, reference));
    signal?.throwIfAborted();
    if (this.closed) throw invalid("demand runtime closed while opening draft");
    if (this.generations.size >= this.maxGenerations) {
      const old = [...this.generations].find(([, value]) => value.running.size === 0);
      if (!old) throw invalid("all development generations are leased; retry after production drains");
      await this.release(old[0]);
    }
    if (this.generations.has(reference.generation)) return this.generations.get(reference.generation);
    const inputs = directory.inputs;
    state = {
      reference: { ...reference },
      bindingReference: reference,
      value,
      planDirectory: directory,
      materialized: directory.materialized,
      inputs,
      pending: new PendingDemandInputs(inputs),
      results: new Map(),
      running: new Map(),
      searchResults: new Map(),
      searchReservations: new Map(),
      searchBytes: 0,
      searchRunning: new Map(),
      progressRunning: new Map(),
      progressed: new Set(),
      directoryWork: null,
      completionJob: null,
      closed: false,
    };
    this.generations.set(reference.generation, state);
    return state;
  }
  async materialize(state, { signal } = {}) {
    signal?.throwIfAborted();
    if (!state.materialized) {
      const value = await state.planDirectory.materialize({ signal });
      immutable(validatePlan(value, state.reference));
      signal?.throwIfAborted();
      if (state.closed || this.closed || this.generations.get(state.reference.generation) !== state)
        throw invalid("draft expired during materialization");
      state.value = value;
      state.materialized = true;
    }
    return state.value;
  }
  async directory(reference, { signal, ...options } = {}) {
    const { from, limit } = demandDirectoryRange(options);
    const before = { ...this.generations.get(reference?.generation)?.planDirectory.work };
    const state = await this.open(reference, { signal });
    const total = state.planDirectory.count;
    if (from > total)
      throw Object.assign(Error("demand directory range exceeds generation"), {
        code: "DEVELOPMENT_DIRECTORY_RANGE",
        statusCode: 400,
      });
    const to = Math.min(total, from + limit);
    const rows = await state.planDirectory.range(from, to, { signal });
    signal?.throwIfAborted();
    if (state.closed || this.closed) throw invalid("draft expired during directory read");
    const work = Object.fromEntries(
      Object.entries(state.planDirectory.work).map(([key, value]) => [key, value - (before[key] ?? 0)]),
    );
    const parts = demandDirectoryRows(rows, state.results);
    return {
      version: 2,
      range: { from, to, total },
      next: to < total ? to : null,
      parts,
      work: { ...work, demandDirectoryRowsRead: parts.length, demandDirectoryCompatibilityRows: 0 },
    };
  }
  async demand(reference, inputs, { signal, includePending = true } = {}) {
    if (typeof includePending !== "boolean") throw invalid("invalid demand response requirement");
    const state = await this.open(reference, { signal }),
      available = state.inputs;
    if (
      !Array.isArray(inputs) ||
      (await Promise.all(inputs.map((input) => available.has(input, { signal })))).some((value) => !value)
    )
      throw invalid("demand is outside the frozen generation");
    const results = [];
    // Batch only the requested closure. Deferred producers are not read at all.
    for (const input of new Set(inputs)) {
      signal?.throwIfAborted();
      if (state.closed) throw invalid("draft lease expired");
      await state.planDirectory.verifyInput(input, { signal });
      if (!state.results.has(input)) {
        let job = state.running.get(input);
        if (job?.controller.signal.aborted) {
          await job.promise.catch(() => {});
          signal?.throwIfAborted();
          if (state.closed || this.closed) throw invalid("draft expired while draining cancelled producer");
          job = state.running.get(input);
        }
        if (!job) {
          const controller = new AbortController();
          job = { controller, users: 0 };
          job.promise = (async () => {
            const taskSize = (await stat(this.store.file(input))).size;
            const reservation = Math.max(64 * 2 ** 20, taskSize * 32);
            return this.budget.run(reservation, async () => {
              controller.signal.throwIfAborted();
              const receipt = path.join(this.store.root, "demand-results", input + ".json");
              try {
                const saved = JSON.parse(await readFile(receipt, "utf8"));
                if (
                  saved.input === input &&
                  saved.implementation === state.value.implementation &&
                  HASH.test(saved.body)
                ) {
                  const encoded = await this.store.get(saved.body);
                  if (encoded) {
                    const record = deserialize(encoded);
                    await this.verify(record, controller.signal, state.value.analysisKey);
                    controller.signal.throwIfAborted();
                    if (state.closed || this.closed) throw invalid("draft expired during restoration");
                    state.results.set(input, Object.freeze({ body: saved.body, result: immutable(record) }));
                    state.pending.delete(input);
                    return record;
                  }
                }
              } catch (error) {
                if (controller.signal.aborted) throw controller.signal.reason;
                if (
                  error.code !== "ENOENT" &&
                  error.code !== "PREPARED_WEB_UNIT_INVALID" &&
                  error.code !== "SEMANTIC_BLOCK_INVALID" &&
                  error.code !== "DEVELOPMENT_DEMAND_INVALID" &&
                  !(error instanceof SyntaxError) &&
                  !(error instanceof Error && /deserialize/u.test(error.message))
                )
                  throw error;
              }
              const bytes = await this.store.get(input);
              if (!bytes) throw invalid("missing pending producer");
              let task;
              try {
                task = deserialize(bytes);
              } catch {
                throw invalid("invalid pending producer encoding");
              }
              if (
                task?.version !== 1 ||
                task.engine !== process.versions.v8 ||
                task.analysisKey !== state.value.analysisKey ||
                (!task.node && task.kind !== "semantic-page") ||
                !HASH.test(task.semanticContext ?? "") ||
                digest(canonical([task.regionKey, task.analysisKey, task.codeKey])) !==
                  state.value.implementation
              )
                throw invalid("pending producer implementation mismatch");
              let result = task.kind === "semantic-page" ? structuredClone(task.inherited) : null;
              if (!result)
                [result] = await this.execute([{ ...task, ordinal: 0 }], {
                  cacheRoot: this.store.root,
                  semanticIR: true,
                  semanticPage: true,
                  analysisKey: task.analysisKey,
                  workers: this.workers,
                  inline: this.inline,
                  signal: controller.signal,
                });
              controller.signal.throwIfAborted();
              if (state.closed || this.closed) throw invalid("draft expired during production");
              if (!isSemanticDocument({ version: 2, parts: [result?.block] }))
                throw invalid("producer returned an incomplete unit");
              if (!result.semanticPage) {
                const { codeTokenClass } = await import("../../../render/code/code-palette.mjs");
                const [ready] = await this.execute(
                  [
                    {
                      kind: "semantic-page",
                      ordinal: 0,
                      block: result.block,
                      analysisKey: task.analysisKey,
                      palette: result.block.palette.map((rule) => [rule, codeTokenClass(rule)]),
                    },
                  ],
                  {
                    cacheRoot: this.store.root,
                    workers: this.workers,
                    inline: this.inline,
                    signal: controller.signal,
                  },
                );
                result.semanticPage = ready;
              }
              controller.signal.throwIfAborted();
              const record = immutable({
                ...result,
                ordinal: 0,
                ...(HASH.test(task.recoveryBody ?? "") ? { recoveryBody: task.recoveryBody } : {}),
              });
              const body = await this.store.put(serialize(record));
              controller.signal.throwIfAborted();
              if (state.closed || this.closed) throw invalid("draft expired before publication");
              await this.verify(record, controller.signal, state.value.analysisKey);
              await atomicWrite(
                receipt,
                JSON.stringify({ version: 1, input, implementation: state.value.implementation, body }),
                {
                  signal: controller.signal,
                  beforePublish: () => {
                    if (state.closed || this.closed) throw invalid("draft expired before result receipt");
                  },
                },
              );
              state.results.set(input, Object.freeze({ body, result: record }));
              state.pending.delete(input);
              return record;
            });
          })().finally(() => state.running.delete(input));
          // A cancelled observer may stop waiting before the producer drains.
          job.promise.catch(() => {});
          state.running.set(input, job);
        }
        job.users++;
        try {
          await observe(job.promise, signal);
        } finally {
          if (--job.users === 0 && !state.results.has(input))
            job.controller.abort(new DOMException("Demand has no observers", "AbortError"));
        }
      }
      signal?.throwIfAborted();
      const progress = demandProgress(state.bindingReference);
      if (progress && !state.progressed.has(input)) {
        let job = state.progressRunning.get(input);
        if (!job) {
          job = Promise.resolve()
            .then(async () => {
              const assertCurrent = () => {
                if (state.closed || this.closed) throw invalid("draft expired during directory publication");
              };
              assertCurrent();
              const work = await progress(input, state.results.get(input).result, assertCurrent);
              assertCurrent();
              if (work) state.directoryWork = work;
              state.progressed.add(input);
            })
            .finally(() => state.progressRunning.delete(input));
          job.catch(() => {});
          state.progressRunning.set(input, job);
        }
        await observe(job, signal);
      }
      signal?.throwIfAborted();
      results.push({ input, ...state.results.get(input) });
    }
    return {
      generation: reference.generation,
      results,
      ...(includePending
        ? { pending: await state.pending.keys({ signal }) }
        : { pendingCount: state.pending.size }),
      ...(state.directoryWork ? { directoryWork: state.directoryWork } : {}),
    };
  }
  async occurrences(reference, input, { signal } = {}) {
    const state = await this.open(reference, { signal });
    if (!(await state.inputs.has(input, { signal })))
      throw invalid("producer is outside the frozen generation");
    return state.planDirectory.verifyInput(input, { signal });
  }
  async verify(result, signal, analysisKey) {
    if (
      result?.semanticPage?.analysisKey !== analysisKey ||
      !isSemanticDocument({ version: 2, parts: [result?.block] }) ||
      !result.semanticPage
    )
      throw invalid("incomplete persisted producer result");
    try {
      if (result.semanticPage.delivery)
        await this.reader.deliveryReader.read(result.semanticPage, { signal });
      else await this.reader.borrow(result.semanticPage, { signal });
    } catch (error) {
      if (error.code === "PREPARED_WEB_UNIT_INVALID" && error.stage === "read")
        error.unitBody = result.block.body;
      throw error;
    }
  }
  async inheritedFacts(state, input, lookup, { signal } = {}) {
    signal?.throwIfAborted();
    if (typeof lookup !== "function") return null;
    if (!(await state.inputs.has(input, { signal })))
      throw invalid("reference demand is outside the frozen generation");
    await state.planDirectory.verifyInput(input, { signal });
    const taskSize = (await stat(this.store.file(input))).size;
    return this.budget.run(Math.max(64 * 2 ** 20, taskSize * 32), async () => {
      signal?.throwIfAborted();
      const bytes = await this.store.get(input);
      if (!bytes) throw invalid("missing producer recipe for reference binding");
      const task = deserialize(bytes),
        work = { unitProducerInputBytesRead: bytes.length, unitProducerInputReads: 1 };
      if (
        task?.version !== 1 ||
        task.engine !== process.versions.v8 ||
        task.analysisKey !== state.value.analysisKey ||
        digest(canonical([task.regionKey, task.analysisKey, task.codeKey])) !== state.value.implementation
      )
        throw invalid("reference producer implementation mismatch");
      if (task.force) return { entry: null, work };
      let key;
      if (task.node) {
        const { resolveRegionTask, semanticRegionInputKey } =
          await import("../../article/blocks/block-render-kernel.mjs");
        const resolved = await resolveRegionTask(
          { ...task, cacheRoot: this.store.root },
          { onWork: (delta) => Object.assign(work, delta) },
        );
        signal?.throwIfAborted();
        key = semanticBlockInputKey(semanticRegionInputKey(resolved));
      } else if (
        task.kind === "semantic-page" &&
        isSemanticDocument({ version: 2, parts: [task.inherited?.block] })
      )
        key = task.inherited.block.input;
      const entry = key && lookup(key);
      if (
        entry &&
        (entry.block?.input !== key ||
          !isSemanticDocument({ version: 2, parts: [entry.block] }) ||
          !nativeUnitDelivery(entry.unit?.value, entry.unit?.delivery))
      )
        throw invalid("reference binding is not authenticated for this producer");
      if (entry && entry.unit.reference?.analysisKey !== state.value.analysisKey)
        return { entry: null, work };
      signal?.throwIfAborted();
      if (state.closed || this.closed) throw invalid("draft expired during source reference binding");
      return { entry: entry ?? null, work };
    });
  }
  retireSearchFacts(state, input) {
    const unit = state.searchResults.get(input);
    if (!unit) return;
    state.searchResults.delete(input);
    state.searchBytes -= unit.factsBytes * 4;
    state.searchReservations.get(input)?.release();
    state.searchReservations.delete(input);
  }
  async searchFacts(state, input, { signal } = {}) {
    if (!(await state.inputs.has(input, { signal })))
      throw invalid("search is outside the frozen generation");
    await state.planDirectory.verifyInput(input, { signal });
    if (state.searchResults.has(input)) {
      state.searchReservations.get(input)?.touch();
      return { unit: state.searchResults.get(input), work: { demandSearchFactsResident: 1 } };
    }
    let job = state.searchRunning.get(input);
    if (job?.controller.signal.aborted) {
      await job.promise.catch(() => {});
      signal?.throwIfAborted();
      job = state.searchRunning.get(input);
    }
    if (!job) {
      const controller = new AbortController();
      job = { controller, users: 0 };
      job.promise = (async () => {
        const taskSize = (await stat(this.store.file(input))).size;
        return this.budget.run(Math.max(64 * 2 ** 20, taskSize * 32), async () => {
          controller.signal.throwIfAborted();
          const bytes = await this.store.get(input);
          if (!bytes) throw invalid("missing search producer recipe");
          const task = deserialize(bytes);
          if (
            task?.version !== 1 ||
            task.engine !== process.versions.v8 ||
            task.analysisKey !== state.value.analysisKey ||
            digest(canonical([task.regionKey, task.analysisKey, task.codeKey])) !== state.value.implementation
          )
            throw invalid("search producer implementation mismatch");
          // An inherited body with no Web envelope still uses its ordinary
          // repair producer. Newly admitted regions take the metadata boundary.
          if (!task.node)
            throw Object.assign(Error("search needs a region recipe"), {
              code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
              statusCode: 409,
            });
          const [result] = await this.execute([{ ...task, kind: "region-search", ordinal: 0 }], {
            cacheRoot: this.store.root,
            workers: this.workers,
            inline: this.inline,
            signal: controller.signal,
            semanticPage: false,
          });
          const unit = await readSearchUnitFacts(this.store, result.facts);
          controller.signal.throwIfAborted();
          if (state.closed || this.closed) throw invalid("draft expired during search production");
          const charge = unit.factsBytes * 4,
            limit = this.reader.deliveryReader.maxBytes;
          if (charge <= limit) {
            while (state.searchResults.size && state.searchBytes + charge > limit) {
              const key = state.searchResults.keys().next().value;
              this.retireSearchFacts(state, key);
            }
            const residency = this.reader.residency;
            const reservation = residency?.claim(charge, () => this.retireSearchFacts(state, input));
            if (!residency || reservation) {
              state.searchResults.set(input, unit);
              state.searchBytes += charge;
              if (reservation) state.searchReservations.set(input, reservation);
            }
          }
          return { unit, work: result.work };
        });
      })().finally(() => state.searchRunning.delete(input));
      job.promise.catch(() => {});
      state.searchRunning.set(input, job);
    }
    job.users++;
    try {
      return await observe(job.promise, signal);
    } finally {
      if (--job.users === 0 && !state.searchResults.has(input))
        job.controller.abort(new DOMException("Search has no observers", "AbortError"));
    }
  }
  async complete(reference, { signal } = {}) {
    const state = await this.open(reference, { signal });
    let job = state.completionJob;
    if (job?.controller.signal.aborted) {
      await job.promise.catch(() => {});
      signal?.throwIfAborted();
      job = state.completionJob;
    }
    if (!job) {
      const controller = new AbortController();
      job = { controller, users: 0, finished: false };
      job.promise = this.finishDocument(state, state.bindingReference, { signal: controller.signal }).finally(
        () => {
          job.finished = true;
          if (state.completionJob === job) state.completionJob = null;
        },
      );
      job.promise.catch(() => {});
      state.completionJob = job;
    }
    job.users++;
    try {
      return await observe(job.promise, signal);
    } finally {
      if (--job.users === 0 && !job.finished)
        job.controller.abort(new DOMException("Completion has no observers", "AbortError"));
    }
  }
  /** A projection is a demand consumer, not a completed delivery receipt.
   * Its consumer authenticates the products it reads. Original semantic bodies
   * and the full resource closure are still checked exclusively by complete(). */
  async project(reference, { signal, purpose } = {}) {
    if (!["search", "page"].includes(purpose)) throw invalid("unsupported demand projection");
    const state = await this.open(reference, { signal });
    await observe(Promise.all([...state.progressRunning.values()]), signal);
    signal?.throwIfAborted();
    if (state.closed || this.closed) throw invalid("draft expired during projection");
    await this.materialize(state, { signal });
    return this.projectDocument(state, reference);
  }
  documentResults(state) {
    if (state.pending.size) throw pending();
    return state.value.parts
      .filter((part) => part.kind !== "literal")
      .map((part) => {
        const result = part.kind === "ready" ? part.result : state.results.get(part.input)?.result;
        if (!result) throw pending();
        return positionDemandPart({ kind: "ready", result }, demandPosition(part)).result;
      });
  }
  projectDocument(state, reference, results) {
    if (state.pending.size) throw pending();
    const work = { demandProjectionReferences: results?.length ?? 0 };
    const native = this.semanticProjection.project(state.value, state.results, (v) => Object.assign(work, v));
    if (native && !results) return { generation: reference.generation, ...native, work };
    results ??= this.documentResults(state);
    work.demandProjectionReferences = results.length;
    let index = 0;
    const semanticDocument = native?.semanticDocument ?? {
      version: 2,
      parts: state.value.parts.map((part) => (part.kind === "literal" ? part : results[index++].block)),
    };
    if (!isSemanticDocument(semanticDocument)) throw invalid("draft has invalid semantic projection");
    return {
      generation: reference.generation,
      semanticDocument,
      work,
      preparedBlocks: new Map(results.map((result) => [result.block.body, result.semanticPage])),
      symbolOutputs:
        native?.symbolOutputs ?? Object.assign({}, ...results.map((result) => result.symbolOutputs ?? {})),
    };
  }
  async finishDocument(state, reference, { signal } = {}) {
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (state.closed || this.closed || this.generations.get(reference.generation) !== state)
        throw invalid("draft expired during completion");
    };
    assertCurrent();
    await observe(Promise.all([...state.progressRunning.values()]), signal);
    assertCurrent();
    await this.materialize(state, { signal });
    assertCurrent();
    const results = this.documentResults(state);
    for (const result of results) {
      assertCurrent();
      await this.verify(result, signal, state.value.analysisKey);
      await verifySemanticBlock(this.store, result.block, { signal });
    }
    assertCurrent();
    const complete = demandCompletion(reference);
    if (complete) {
      await complete(state.results, assertCurrent);
      assertCurrent();
      clearDemandCompletion(reference);
    }
    return this.projectDocument(state, reference, results);
  }
  async release(generation) {
    const state = this.generations.get(generation);
    if (!state) return;
    state.closed = true;
    state.completionJob?.controller.abort(new DOMException("Draft released", "AbortError"));
    for (const job of state.running.values())
      job.controller.abort(new DOMException("Draft released", "AbortError"));
    for (const job of state.searchRunning.values())
      job.controller.abort(new DOMException("Draft released", "AbortError"));
    await Promise.allSettled([...state.searchRunning.values()].map((job) => job.promise));
    await Promise.allSettled([...state.running.values()].map((job) => job.promise));
    await Promise.allSettled([...state.progressRunning.values()]);
    if (state.completionJob) await state.completionJob.promise.catch(() => {});
    for (const input of state.searchResults.keys()) this.retireSearchFacts(state, input);
    clearDemandBindings(state.bindingReference);
    this.generations.delete(generation);
  }
  async close() {
    this.closed = true;
    await Promise.all([...this.generations.keys()].map((id) => this.release(id)));
    this.reader.clear();
    this.semanticProjection.clear();
  }
}
