import { diagnosticRecords } from "../execution/diagnostics.mjs";
import { BuildSession } from "../execution/build-session.mjs";
import {
  generationChangeSet,
  captureGenerationChangeSet,
  mergeGenerationChangeSets,
} from "../output/generation-change-set.mjs";

/** Watch events are hints. Reconciliation requests use exactly the same core
 * snapshot checks as CLI requests. Only latest successful receipts are exposed. */
export class DevController {
  constructor({ build, presentation, request = {}, notify = () => {} }) {
    this.request = structuredClone(request);
    this.notify = notify;
    this.receipt = null;
    this.drafts = [];
    this.revision = 0;
    this.epoch = 0;
    this.busy = false;
    this.error = null;
    this.diagnostics = [];
    this.closed = false;
    this.pendingChanges = undefined;
    this.session = new BuildSession(async ({ epoch, ...input }) => {
      let result = await build(input, { epoch });
      if (presentation && !result.developmentDrafts)
        for (;;) {
          const revision = this.presentationRevision;
          result = await presentation({ baseline: result, change: { force: true }, signal: input.signal });
          if (revision === this.presentationRevision) break;
        }
      return result;
    });
    this.presentation = presentation ? new BuildSession(presentation) : null;
    this.presentationRevision = 0;
    this.presentationBusy = false;
    this.presentationError = null;
    this.presentationDiagnostics = [];
  }
  status() {
    return {
      generation: this.receipt?.generation ?? null,
      drafts: this.drafts,
      busy: this.busy || this.presentationBusy,
      error: this.error ?? this.presentationError,
      diagnostics: [...this.diagnostics, ...this.presentationDiagnostics],
      revision: this.revision,
      counters: { ...this.session.counters },
      ...(this.presentation ? { presentationCounters: { ...this.presentation.counters } } : {}),
    };
  }
  async rebuild({ restart = false, reason = "watch", documentEdits, changeSet } = {}) {
    if (this.closed) throw Error("development compiler is closed");
    const observed = changeSet
      ? captureGenerationChangeSet(changeSet)
      : generationChangeSet({ reasons: [reason] });
    const baseGeneration = this.receipt?.generation ?? null;
    const matchesBaseline = observed.baseGeneration === null || observed.baseGeneration === baseGeneration;
    this.pendingChanges = mergeGenerationChangeSets(
      this.pendingChanges,
      generationChangeSet({
        ...observed,
        baseGeneration: matchesBaseline ? baseGeneration : null,
        continuity: matchesBaseline ? observed.continuity : "unknown",
      }),
    );
    const revision = ++this.revision;
    if (restart) this.epoch++;
    this.busy = true;
    this.error = null;
    this.diagnostics = [];
    this.notify({ type: "building", ...this.status(), reason });
    try {
      const next = await this.session.request({
        ...this.request,
        epoch: this.epoch,
        changeSet: this.pendingChanges,
        ...(documentEdits === undefined ? {} : { documentEdits }),
      });
      if (next.superseded || revision !== this.revision || this.closed) return null;
      if (next.developmentDrafts) {
        const previous = this.drafts;
        this.drafts = next.developmentDrafts;
        this.busy = false;
        this.notify({ type: "draft", base: this.receipt?.generation ?? null, previous, drafts: this.drafts });
        return next;
      }
      const before = this.receipt;
      this.drafts = [];
      const changed =
        before?.receipt && next.outputChanges?.from === before.receipt
          ? [...next.outputChanges.names].sort()
          : Object.keys({ ...before?.outputs, ...next.outputs })
              .filter((file) => before?.outputs[file] !== next.outputs[file])
              .sort();
      this.receipt = next;
      this.presentationError = null;
      this.presentationDiagnostics = [];
      this.pendingChanges = undefined;
      this.busy = false;
      this.notify({ type: "commit", from: before?.generation ?? null, to: next.generation, changed });
      return next;
    } catch (error) {
      if (revision !== this.revision || this.closed || error.name === "AbortError") return null;
      this.busy = false;
      this.error = error.message;
      this.diagnostics = diagnosticRecords(error, { stage: "dev" });
      this.notify({ type: "failure", ...this.status() });
      throw error;
    }
  }
  /** Browser resources advance the accepted page independently of a source
   * compilation. Its dirty source set remains owned by the content session. */
  async present(change) {
    if (!this.presentation || this.closed || !this.receipt) return null;
    const revision = ++this.presentationRevision;
    this.presentationBusy = true;
    this.presentationError = null;
    this.presentationDiagnostics = [];
    this.notify({ type: "building", ...this.status(), reason: "browser-resources" });
    try {
      for (;;) {
        const baseline = this.receipt;
        const next = await this.presentation.request({ baseline, change });
        if (next.superseded || revision !== this.presentationRevision || this.closed) return null;
        // A content commit can overtake resource production. Rebase through
        // its new immutable page, never replace it with the older content.
        if (this.receipt !== baseline) continue;
        const changed = Object.keys({ ...baseline.outputs, ...next.outputs })
          .filter((file) => baseline.outputs[file] !== next.outputs[file])
          .sort();
        this.receipt = next;
        this.notify({ type: "commit", from: baseline.generation, to: next.generation, changed });
        return next;
      }
    } catch (error) {
      if (revision !== this.presentationRevision || this.closed || error.name === "AbortError") return null;
      this.presentationError = error.message;
      this.presentationDiagnostics = diagnosticRecords(error, { stage: "dev-assets" });
      this.notify({ type: "failure", ...this.status() });
      throw error;
    } finally {
      if (revision === this.presentationRevision) this.presentationBusy = false;
    }
  }
  async close() {
    this.closed = true;
    await Promise.all([this.session.close(), this.presentation?.close()]);
    this.busy = false;
  }
}
