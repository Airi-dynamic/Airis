import { digest, keyOf } from "../../storage/content-identity.mjs";
import { MarkdownSyntaxSession, syntaxSnapshotStorageCharge, nativeSyntaxIndex } from "./markdown-syntax.mjs";
import { documentInput, readDocumentInput } from "../input/document-input.mjs";

/** Conservative serialized-shape accounting, not a hard V8 heap measurement.
 * Count repeated string values as separate allocations and shared objects once. */
export function syntaxSnapshotCharge(snapshot) {
  const reserved = syntaxSnapshotStorageCharge(snapshot);
  if (reserved !== undefined) return reserved;
  const seen = new Set(),
    pending = [snapshot];
  let bytes = 0;
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      bytes += 32 + value.length * 2;
      continue;
    }
    if (!value || typeof value !== "object") {
      bytes += 8;
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    const values = Object.values(value);
    bytes += 64 + values.length * 24;
    for (const item of values) pending.push(item);
  }
  return bytes;
}

/** Worker-local parser acceleration. A trial becomes a baseline only after its
 * consumer accepts the compilation; failed work never advances editing state. */
export class SyntaxCache {
  constructor({
    maxBytes = 32 * 2 ** 20,
    maxEntries = 4,
    maxSourceBytes = 2 ** 20,
    residency,
    onEvict,
  } = {}) {
    if (![maxBytes, maxEntries, maxSourceBytes].every((value) => Number.isSafeInteger(value) && value >= 0))
      throw Error("invalid syntax cache budget");
    Object.assign(this, { maxBytes, maxEntries, maxSourceBytes });
    this.residency = residency;
    this.onEvict = onEvict;
    this.active = 0;
    this.entries = new Map();
    this.bytes = 0;
  }
  pin() {
    this.active++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.active--;
      }
    };
  }
  remove(document, { evicted = false } = {}) {
    const entry = this.entries.get(document);
    if (!entry) return;
    this.entries.delete(document);
    this.bytes -= entry.bytes;
    entry.reservation?.release();
    if (evicted) this.onEvict?.(document);
  }
  retain(document, entry) {
    if (this.residency) {
      entry.reservation = this.residency.claim(entry.bytes, () => this.remove(document, { evicted: true }), {
        protected: () => this.active > 0,
      });
      if (!entry.reservation) return false;
    }
    this.entries.set(document, entry);
    this.bytes += entry.bytes;
    return true;
  }
  clear() {
    for (const document of this.entries.keys()) this.remove(document, { evicted: true });
  }
  /** Scheduling hints only. Consumers still verify their own generation. */
  retainedInputs() {
    return [...this.entries.keys()].map((document) => keyOf("document-syntax", document));
  }
  /** Install a validated native producer result before an invocation begins.
   * A disk hit cannot replace a newer accepted editor baseline or bypass the
   * same source/residency budget used by ordinary parsing. */
  restore(document, snapshot) {
    if (!nativeSyntaxIndex(snapshot) || snapshot.document !== document)
      throw Error("syntax restoration requires a native document snapshot");
    if (
      this.entries.has(document) ||
      !this.maxEntries ||
      !this.maxBytes ||
      Buffer.byteLength(snapshot.source, "utf8") > this.maxSourceBytes
    )
      return false;
    const bytes = syntaxSnapshotCharge(snapshot);
    if (bytes > this.maxBytes) return false;
    while (
      this.entries.size &&
      (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes)
    ) {
      const oldest = this.entries.keys().next().value;
      this.remove(oldest, { evicted: true });
    }
    const session = new MarkdownSyntaxSession(document);
    session.current = snapshot;
    return this.retain(document, {
      session,
      bytes,
      generation: digest(snapshot.source),
      sourceLength: snapshot.source.length,
    });
  }
  prepare(document, source, options) {
    const trial = this.begin(document, source, options);
    trial.commit();
    return {
      snapshot: trial.snapshot,
      counters: trial.counters,
      generation: trial.generation,
      source: trial.source,
    };
  }
  begin(document, source, { force = false, edits, editBaseGeneration, inputEvidence, onWork } = {}) {
    if (
      typeof document !== "string" ||
      !document ||
      !(typeof source === "string" || (source && typeof source === "object"))
    )
      throw Error("invalid syntax cache input");
    const previous = this.entries.get(document);
    previous?.reservation?.touch();
    const session = previous && !force ? previous.session.fork() : new MarkdownSyntaxSession(document);
    // Saved-file edits were admitted against the publication baseline. A worker
    // may retain a different (or no) generation after failure/eviction; its memo
    // is only acceleration, so fall back to the canonical full-text input.
    const expectedSource = typeof source === "string" ? source : undefined;
    let evidence =
      typeof source === "string" ? documentInput(source, { evidence: inputEvidence, onWork }) : undefined;
    if (editBaseGeneration !== undefined) {
      if (
        typeof source !== "string" ||
        typeof editBaseGeneration !== "string" ||
        !/^[a-f0-9]{64}$/u.test(editBaseGeneration)
      )
        throw Error("invalid edit baseline identity");
      if (
        !force &&
        previous?.generation === editBaseGeneration &&
        readDocumentInput(evidence, source).bytes <= this.maxSourceBytes
      ) {
        source = { baseGeneration: editBaseGeneration, edits };
      } else edits = undefined;
    }
    const editing = typeof source !== "string";
    let applied;
    if (typeof source !== "string") {
      if (!previous || source.baseGeneration !== previous.generation)
        throw Error("stale or missing accepted document generation");
      if (!Array.isArray(source.edits)) throw Error("invalid document edits");
      let estimatedLength = previous.sourceLength;
      for (const edit of source.edits) {
        if (
          !edit ||
          typeof edit.text !== "string" ||
          !Number.isSafeInteger(edit.start) ||
          !Number.isSafeInteger(edit.end)
        )
          throw Error("invalid document edit");
        estimatedLength += edit.text.length - (edit.end - edit.start);
      }
      if (estimatedLength > this.maxSourceBytes)
        throw Error("edit exceeds retained syntax budget; submit full text");
      applied = previous.session.fork().applyEdits(source.edits);
      source = applied.source;
      if (expectedSource !== undefined && source !== expectedSource)
        throw Error("saved document edits do not reproduce input snapshot");
      session.current = applied.snapshot;
      if (force) {
        session.current = null;
        applied = null;
      }
    }
    evidence = documentInput(source, { evidence, onWork });
    const captured = readDocumentInput(evidence, source),
      sourceBytes = captured.bytes;
    if (editing && sourceBytes > this.maxSourceBytes)
      throw Error("edit exceeds retained syntax budget; submit full text");
    const generation = captured.digest;
    // Residency selects whether the next invocation can borrow this baseline.
    // It must not select a different parser/model algorithm for large inputs
    // or portable CLI calls. An unretained invocation still owns a native plan.
    const result = applied ?? session.parse(source, { edits: previous && !force ? edits : undefined });
    const bytes = syntaxSnapshotCharge(result.snapshot);
    const retain = Boolean(
      this.maxEntries && this.maxBytes && sourceBytes <= this.maxSourceBytes && bytes <= this.maxBytes,
    );
    Object.assign(result.counters, { bypasses: Number(!retain), evictions: 0 });
    let state = "pending";
    const unpin = this.pin();
    return {
      ...result,
      source,
      generation,
      sourceBytes,
      inputEvidence: evidence,
      commit: () => {
        if (state === "committed") return;
        if (state !== "pending") throw Error("syntax trial was discarded");
        if (this.entries.get(document) !== previous) {
          unpin();
          throw Error("syntax trial baseline was superseded");
        }
        if (previous) this.remove(document);
        if (retain) {
          while (
            this.entries.size &&
            (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes)
          ) {
            const oldest = this.entries.keys().next().value;
            this.remove(oldest, { evicted: true });
            result.counters.evictions++;
          }
          if (!this.retain(document, { session, bytes, generation, sourceLength: source.length }))
            result.counters.bypasses = 1;
        }
        state = "committed";
        unpin();
      },
      discard: () => {
        if (state === "committed") throw Error("syntax trial was already committed");
        state = "discarded";
        unpin();
      },
    };
  }
}
