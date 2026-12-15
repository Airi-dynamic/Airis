import path from "node:path";
import { UnitPlanReader, unitPlanWork } from "../units/persistent-unit-plan.mjs";
import { immutableSyntaxOrigin } from "../../document/syntax/syntax-observation.mjs";
const semanticEncodings = new WeakMap(),
  semanticKeys = new WeakMap(),
  codeEncodings = new WeakMap();
import { syntaxTextOrigin } from "../../document/syntax/markdown-syntax.mjs";
import { stat } from "node:fs/promises";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { ContentStore, openUnitPlanStore } from "../../storage/storage-access.mjs";
import { verifySemanticBlock } from "../../semantic/blocks/semantic-block-proof.mjs";
import { ContentPublicationBuffer } from "../../content/content-publication-buffer.mjs";

// Persistent metadata, not a second Web representation. Body bytes stay in CAS.
// Runtime certificates are bounded and never restored from serialized flags.
const resident = new Map();
// Certificates contain only paths and stat tuples, not Web trees or body bytes.
// Keep a large chapter resident without charging every unit as a body cache.
const MAX_CERTIFICATES = 32768;
const HASH = /^[a-f0-9]{64}$/u;
import { bindUnitTicket, bindUnitResultContent } from "../units/unit-reference.mjs";
export { validUnitDirectoryEntry } from "./unit-directory-entry.mjs";
import { validUnitDirectoryEntry } from "./unit-directory-entry.mjs";
const fingerprint = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const fallback = (reason) => Object.assign(Error(reason), { code: "UNIT_DIRECTORY_COMPATIBILITY" });

export class UnitDirectory {
  static async open({
    cacheRoot,
    document,
    implementation,
    dependencies,
    analysisKey,
    force = false,
    signal,
    assertCurrent,
    deferredProof = false,
    invalidatedBodies = [],
    unitPlanIdentity = null,
    expectedContext,
  }) {
    if (!cacheRoot || !document || !HASH.test(implementation ?? "")) return null;
    const identity = digest(canonical(["unit-directory/1", document, implementation, dependencies]));
    const file = path.join(cacheRoot, "unit-directories", identity + ".json");
    const { UnitCatalogue } = await import("./unit-catalogue.mjs");
    const catalogue = await UnitCatalogue.open({
      file: path.join(cacheRoot, "unit-catalogues", identity + ".sqlite"),
      legacyFile: file,
      identity,
      validateEntry: validUnitDirectoryEntry,
      signal,
    });
    const directory = new UnitDirectory({
      cacheRoot,
      file,
      identity,
      catalogue,
      force,
      deferredProof,
      signal,
      assertCurrent,
      symbolCache: dependencies.symbols?.cache,
      analysisKey,
      invalidatedBodies: new Set(invalidatedBodies),
      unitPlanIdentity,
      expectedContext,
    });
    await directory.openPlan();
    return directory;
  }
  constructor({
    cacheRoot,
    file,
    identity,
    catalogue,
    force,
    deferredProof,
    signal,
    assertCurrent,
    symbolCache,
    analysisKey,
    invalidatedBodies,
    unitPlanIdentity,
    expectedContext,
  }) {
    Object.assign(this, {
      cacheRoot,
      file,
      identity,
      catalogue,
      force,
      deferredProof,
      signal,
      assertCurrent,
      analysisKey,
      invalidatedBodies,
      expectedContext,
    });
    this.store = new ContentStore(cacheRoot);
    this.symbolStore = symbolCache ? new ContentStore(symbolCache) : null;
    this.deferCommit = Boolean(unitPlanIdentity);
    this.cursors = new Map();
    this.certifications = new Map();
    this.accepted = [];
    this.work = Object.assign(catalogue.work, unitPlanWork(), {
      unitDirectoryCandidates: 0,
      unitDirectoryInherited: 0,
      unitDirectoryBodyReads: 0,
      unitDirectoryBodyBytes: 0,
      unitDirectoryInvalid: 0,
      unitDirectoryKeyNodes: 0,
      unitDirectoryKeyHits: 0,
      unitDirectoryKeysReused: 0,
      unitDirectoryKeyHashedBytes: 0,
      unitDirectoryMetadataBytes: catalogue.work.unitCatalogueLegacyBytes,
      unitDirectoryInheritedBodyReads: 0,
      unitDirectoryDeferredProofs: 0,
      unitDirectoryContextInvalidated: 0,
    });
    const plan = catalogue.readPlan();
    this.savedPlan =
      plan &&
      unitPlanIdentity &&
      plan.generation === unitPlanIdentity.generation &&
      plan.dependencies === unitPlanIdentity.dependencies
        ? plan
        : null;
  }
  get packedPlans() {
    return (
      path.basename(this.cacheRoot) === "shared" && path.basename(path.dirname(this.cacheRoot)) === "compiler"
    );
  }
  async openPlan() {
    const plan = this.savedPlan;
    this.plan = null;
    if (!plan) return;
    let store = this.store;
    if (this.packedPlans) {
      try {
        const packed = await openUnitPlanStore(
          this.cacheRoot,
          { version: 1, kind: "unit-plan-catalogue", identity: this.identity },
          { signal: this.signal, headerStore: this.store },
        );
        if (await packed.get(plan.root)) store = packed;
      } catch (error) {
        if (error.code !== "UNIT_PLAN_INVALID") throw error;
      }
    }
    this.plan = new UnitPlanReader(store, plan.root, this.work);
  }
  async planWriteStore({ root } = {}) {
    if (!this.packedPlans) return this.store;
    const store = await openUnitPlanStore(
      this.cacheRoot,
      { version: 1, kind: "unit-plan-catalogue", identity: this.identity },
      { write: true, signal: this.signal, headerStore: this.store },
    );
    if (root && !(await store.get(root))) {
      // A cold demand can still own a legacy loose baseline. Import its exact
      // authenticated closure once before writing a packed successor.
      const publications = new ContentPublicationBuffer(store, { signal: this.signal }),
        legacy = {
          root: this.store.root,
          get: async (hash) => {
            const bytes = await this.store.get(hash);
            if (bytes && (await publications.append(bytes)) !== hash) throw fallback("plan import changed");
            return bytes;
          },
        };
      await new UnitPlanReader(legacy, root, this.work).verify(this.signal);
      await publications.flush();
    }
    return store;
  }
  #reserveCandidate(node, dependencies = null) {
    this.signal?.throwIfAborted();
    // Content and occurrence are distinct. Queues retain duplicate occurrences,
    // and the lowerer checks the public allocation ledger before inheriting.
    const semantic = (value) => {
      if (Array.isArray(value)) return value.map(semantic);
      if (!value || typeof value !== "object") return value;
      this.work.unitDirectoryKeyNodes++;
      return Object.fromEntries(
        Object.keys(value)
          .filter((key) => key !== "position")
          .map((key) => [key, semantic(value[key])]),
      );
    };
    const encode = (value) => {
      const origin = immutableSyntaxOrigin(value);
      if (origin && semanticEncodings.has(origin)) {
        this.work.unitDirectoryKeyHits++;
        return { bytes: semanticEncodings.get(origin), identity: origin };
      }
      const textOrigin = syntaxTextOrigin(value);
      if (textOrigin?.type === "code") {
        // Source binding is an overlay, not new code content. Preserve exactly
        // the old canonical bytes while retaining a token for each real overlay.
        const primary = new Set(["type", "lang", "meta", "value"]);
        const overlay = Object.fromEntries(
          Object.keys(value)
            .filter((key) => key !== "position" && !primary.has(key))
            .map((key) => [key, value[key]]),
        );
        const extra = semantic(overlay),
          overlayKey = canonical([
            Object.keys(value)
              .filter((key) => key !== "position")
              .sort(),
            extra,
          ]);
        let variants = codeEncodings.get(textOrigin),
          record = variants?.get(overlayKey);
        if (record) {
          this.work.unitDirectoryKeyHits++;
          return record;
        }
        // JSON integer-key ordering must stay identical to canonical(), too.
        const names = Object.keys(
          Object.fromEntries(
            Object.keys(value)
              .filter((key) => key !== "position")
              .sort()
              .map((key) => [key, null]),
          ),
        );
        const fields = names
          .map((key) => [key, canonical(primary.has(key) ? textOrigin[key] : extra[key])])
          .filter(([, bytes]) => bytes !== undefined);
        const bytes = "{" + fields.map(([key, bytes]) => canonical(key) + ":" + bytes).join(",") + "}";
        record = { bytes, identity: Object.freeze({}) };
        if (!variants) {
          variants = new Map();
          codeEncodings.set(textOrigin, variants);
        }
        if (variants.size >= 4) variants.delete(variants.keys().next().value);
        variants.set(overlayKey, record);
        return record;
      }
      const bytes = canonical(semantic(origin ?? value));
      if (origin) semanticEncodings.set(origin, bytes);
      return { bytes, identity: origin };
    };
    // A runtime overlay token includes every actual metadata field. It is never
    // recovered from flags or used to skip current source admission.
    const content = encode(node),
      origin = content.identity,
      dependencyKey = encode(dependencies).bytes;
    let keys = origin && semanticKeys.get(origin),
      key = keys?.get(dependencyKey);
    if (key) this.work.unitDirectoryKeysReused++;
    else {
      const encoded = "[" + content.bytes + "," + dependencyKey + "]";
      this.work.unitDirectoryKeyHashedBytes += Buffer.byteLength(encoded);
      key = digest(encoded);
      if (origin) {
        if (!keys) {
          keys = new Map();
          semanticKeys.set(origin, keys);
        }
        if (keys.size >= 4) keys.delete(keys.keys().next().value);
        keys.set(dependencyKey, key);
      }
    }
    const ordinal = this.cursors.get(key) ?? 0;
    this.cursors.set(key, ordinal + 1);
    return { node, key, ordinal };
  }
  async candidate(node, dependencies = null) {
    return this.#admitCandidate(this.#reserveCandidate(node, dependencies));
  }
  /** Reserve occurrence cursors in source order; only independent resource
   * authentication overlaps. Ordered consumption selects the first author
   * error, and every launched reader drains before the caller can clean up. */
  async candidates(requests) {
    return this.#orderedAdmission(
      requests,
      (request) => this.#reserveCandidate(request.node, request.dependencies),
      (reserved) => this.#admitCandidate(reserved),
    );
  }
  async #orderedAdmission(requests, reserve, verify, accept) {
    const limit = this.store.writeConcurrency ?? 1;
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("invalid unit admission concurrency");
    this.signal?.throwIfAborted();
    const pending = new Map();
    let cursor = 0,
      failed = false;
    const admit = () => {
      while (!failed && cursor < requests.length && pending.size < limit) {
        const index = cursor++,
          request = requests[index];
        let reserved;
        try {
          reserved = reserve(request);
        } catch (error) {
          failed = true;
          pending.set(index, Promise.resolve({ ok: false, error }));
          break;
        }
        pending.set(
          index,
          Promise.resolve()
            .then(() => verify(reserved))
            .then(
              (value) => ({ ok: true, value, reserved }),
              (error) => {
                failed = true;
                return { ok: false, error };
              },
            ),
        );
      }
    };
    try {
      admit();
      for (let index = 0; index < requests.length; index++) {
        const result = await pending.get(index);
        if (!result.ok) throw result.error;
        this.signal?.throwIfAborted();
        accept?.(result.reserved, result.value);
        pending.delete(index);
        admit();
      }
    } finally {
      await Promise.all(pending.values());
    }
  }
  async #admitCandidate({ node, key, ordinal }) {
    const entry = this.force
      ? null
      : ((await this.plan?.entryAt(node.position?.start?.offset, key, this.signal)) ??
        this.catalogue.get(key, ordinal));
    const ticket = {
      key,
      ordinal,
      allocations: [],
      inherited: null,
      invalidatedBody: entry && this.invalidatedBodies.has(entry.block.body) ? entry.block.body : null,
    };
    this.work.unitDirectoryCandidates++;
    let proof;
    // Old Context records lack per-occurrence symbol ownership. Reproduce only
    // that unit instead of importing an incomplete proof into a local edit.
    const ownershipMatches = node.lang !== "context" || Number.isSafeInteger(entry?.symbolContexts);
    const contextMatches =
      ownershipMatches && (this.expectedContext === undefined || entry?.context === this.expectedContext);
    if (entry && !contextMatches) this.work.unitDirectoryContextInvalidated++;
    if (
      entry &&
      contextMatches &&
      !ticket.invalidatedBody &&
      (this.deferredProof || (proof = await this.certify(entry)).valid)
    ) {
      ticket.inherited = entry;
      if (this.deferredProof) this.work.unitDirectoryDeferredProofs++;
    }
    this.work.unitDirectoryInheritedBodyReads += proof?.reads ?? 0;
    bindUnitTicket(node, ticket);
    return ticket;
  }
  async certify(entry) {
    // Merge only overlapping reads of the exact same resources. Once settled,
    // the next consumer observes current file stamps again through the verifier.
    const key = canonical([
      entry.block.body,
      entry.block.utf8Bytes,
      entry.block.utf16Length,
      [...new Set(Object.values(entry.symbolOutputs))].sort(),
    ]);
    const prior = this.certifications.get(key);
    if (prior) return { valid: (await prior).valid, reads: 0, bytes: 0 };
    const pending = this.#certify(entry);
    this.certifications.set(key, pending);
    try {
      return await pending;
    } finally {
      this.certifications.delete(key);
    }
  }
  async #certify(entry) {
    // Metadata-only stat detects replacement/truncation/corruption between warm
    // builds. A new process or changed inode must verify the actual CAS bytes.
    const result = { valid: false, reads: 0, bytes: 0 };
    try {
      const proof = await verifySemanticBlock(this.store, entry.block, { signal: this.signal });
      result.reads += proof.reads;
      result.bytes += proof.bytes;
      for (const hash of new Set(Object.values(entry.symbolOutputs))) {
        if (!this.symbolStore) return result;
        const name = this.symbolStore.file(hash);
        const before = fingerprint(await stat(name, { bigint: true }));
        const key = name + ":" + before;
        if (!resident.has(key)) {
          const bytes = await this.symbolStore.get(hash);
          if (!bytes || fingerprint(await stat(name, { bigint: true })) !== before) return result;
          result.reads++;
          result.bytes += bytes.length;
          if (resident.size >= MAX_CERTIFICATES) resident.delete(resident.keys().next().value);
          resident.set(key, true);
        }
      }
      result.valid = true;
      return result;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "SEMANTIC_BLOCK_INVALID") throw error;
      this.work.unitDirectoryInvalid++;
      return result;
    } finally {
      this.work.unitDirectoryBodyReads += result.reads;
      this.work.unitDirectoryBodyBytes += result.bytes;
    }
  }
  inherit(ticket, context, position, ordinal) {
    const entry = ticket.inherited;
    if (!entry || entry.context !== context) throw fallback("unit citation context changed");
    const block = { ...entry.block, sourcePosition: position ?? null };
    const accepted = { ...entry, block };
    this.catalogue.bind(accepted, entry);
    ticket.acceptedIndex = this.accepted.length;
    this.accepted.push(accepted);
    this.work.unitDirectoryInherited++;
    const result = {
      block,
      symbolOutputs: entry.symbolOutputs,
      symbolContexts: entry.symbolContexts,
      ordinal,
      ...(entry.prepared &&
      entry.prepared.key === this.analysisKey &&
      entry.prepared.reference.analysisKey === this.analysisKey &&
      entry.prepared.engine === process.versions.v8
        ? { semanticPage: entry.prepared.reference }
        : {}),
      highlighted: 0,
      reused: 0,
      regionReused: 1,
      regionBuilt: 0,
    };
    // Bind to the catalogue entry, not the newly positioned envelope. The
    // prepared-analysis variant is checked by the recipe encoder as well.
    bindUnitResultContent(result, entry);
    return result;
  }
  #recordEntry(ticket, result, context) {
    if (!ticket || !result.block) return;
    const entry = {
      key: ticket.key,
      allocations: ticket.allocations,
      context,
      block: result.block,
      symbolOutputs: result.symbolOutputs ?? {},
      symbolContexts: result.symbolContexts,
    };
    if (result.semanticPage && HASH.test(this.analysisKey ?? "")) {
      if (result.semanticPage.analysisKey !== this.analysisKey)
        throw Error("prepared unit belongs to a different analysis producer");
      const { cacheReused: _cacheReused, ...reference } = result.semanticPage;
      entry.prepared = { key: this.analysisKey, engine: process.versions.v8, reference };
    }
    if (!validUnitDirectoryEntry(entry)) throw Error("invalid produced unit directory entry");
    return entry;
  }
  #acceptRecord(ticket, entry) {
    if (!entry) return;
    if (ticket.acceptedIndex !== undefined) this.accepted[ticket.acceptedIndex] = entry;
    else {
      ticket.acceptedIndex = this.accepted.length;
      this.accepted.push(entry);
    }
    return entry;
  }
  async record(ticket, result, context) {
    const entry = this.#recordEntry(ticket, result, context);
    if (!entry) return;
    if (!(await this.certify(entry)).valid) throw Error("produced unit payload cannot be verified");
    return this.#acceptRecord(ticket, entry);
  }
  async recordMany(requests) {
    return this.#orderedAdmission(
      requests,
      (request) => ({
        ticket: request.ticket,
        entry: this.#recordEntry(request.ticket, request.result, request.context),
      }),
      async ({ entry }) => {
        if (entry && !(await this.certify(entry)).valid)
          throw Error("produced unit payload cannot be verified");
        return entry;
      },
      ({ ticket }, entry) => this.#acceptRecord(ticket, entry),
    );
  }
  async commitProduced(ticket, result, context) {
    if (!ticket) return null;
    const run = async () => {
      const index = ticket.acceptedIndex,
        prior = index === undefined ? undefined : this.accepted[index],
        length = this.accepted.length;
      try {
        const entry = await this.record(ticket, result, context);
        await this.catalogue.publishChanges([{ entry, ordinal: ticket.ordinal }], this.cursors, {
          signal: this.signal,
          assertCurrent: this.assertCurrent,
        });
        return { ...this.work };
      } catch (error) {
        if (index === undefined) {
          this.accepted.length = length;
          delete ticket.acceptedIndex;
        } else this.accepted[index] = prior;
        throw error;
      }
    };
    const job = (this.writeTail ?? Promise.resolve()).then(run);
    this.writeTail = job.catch(() => {});
    return job;
  }
  finishRead(options) {
    this.catalogue.finishRead(options);
  }
  async commit() {
    if (this.deferCommit) {
      this.commitRequested = true;
      this.finishRead();
      return;
    }
    return this.publish();
  }
  async publish({ plan } = {}) {
    this.signal?.throwIfAborted();
    this.assertCurrent?.();
    // Preserve source ordering even though worker completion is arbitrary.
    const entries = [...this.accepted].sort(
      (a, b) => (a.block.sourcePosition?.start?.offset ?? 0) - (b.block.sourcePosition?.start?.offset ?? 0),
    );
    await this.catalogue.publish(entries, { signal: this.signal, assertCurrent: this.assertCurrent, plan });
  }
}
