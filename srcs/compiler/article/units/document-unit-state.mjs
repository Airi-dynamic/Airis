import { unitOrder as sequence, unitOrderAt as at, UnitInputIndex } from "./unit-order.mjs";
import { structuralUnitScope } from "./unit-splice-scope.mjs";
import { SourceOwnerIndex } from "../../source/bindings/source-owner-index.mjs";
import {
  nativeSyntaxIndex,
  syntaxUnitDelta,
  materializeMarkdownSyntax,
} from "../../document/syntax/markdown-syntax.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import {
  captureDocumentPlan,
  documentPlanUnitAt,
  relocateDocumentPlanUnit,
  spliceDocumentPlanUnits,
} from "../../kernel/document-runtime.mjs";
import { immutable, isCertifiedImmutable } from "../../kernel/value-runtime.mjs";
import {
  captureSourceProjection,
  relocateSourceProjection,
} from "../../source/bindings/source-projection.mjs";
import {
  captureSemanticContributions,
  replaceSemanticContributions,
  semanticContributionFamily,
  nativeContributionTree,
  deliveryContent,
} from "../../semantic/article/semantic-contributions.mjs";
import {
  persistUnitPlan,
  bindDocumentPlanReference,
  unitPlanWork,
  UnitPlanReader,
  releaseDocumentPlanTree,
  advanceDocumentPlanRoot,
  openDocumentPlanReference,
} from "./persistent-unit-plan.mjs";
import { releaseCapturedDemandPlan } from "../demand/demand-plan-store.mjs";
import { markdownUnitKinds } from "../../document/syntax/markdown-unit-contract.mjs";
import {
  capturedDemandPlan,
  rebaseDemandPlan,
  clearDemandBindings,
  captureDemandFragment,
} from "../demand/demand-plan.mjs";
import { demandContributions, demandPosition, positionDemandPart } from "../demand/demand-contributions.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { scanSourceCitations } from "../../source/bindings/source-citations.mjs";
import {
  captureUnitSymbols,
  joinUnitSymbols,
  emptyUnitSymbols,
  symbolsFromUnits,
  symbolsMatchUnits,
} from "../../symbols/reader/unit-symbol-contributions.mjs";

import { captureUnitCompileScope, unitCompileScope } from "./unit-compile-scope.mjs";
import { lowerReaderMetadata } from "../../../plugins/markdown/remark-doc-cleanup.mjs";
import { visitSyntaxNodes } from "../../document/syntax/syntax-observation.mjs";
import { readDocumentArtifact } from "../../document/input/document-cache.mjs";
import { sourceExcerptFacts } from "../../source/verification/source-evidence-facts.mjs";
import { captureStoredParagraphPageEdit } from "../regions/stored-paragraph-page-edit.mjs";
const incompatibleHtml = new WeakMap();
function needsWholeDocument(syntax, index) {
  if (!syntax.hasHtml) return false;
  for (const { ordinal, block } of index.matching(["html"])) {
    const payload = block.stored;
    let unsafe = incompatibleHtml.get(payload);
    if (unsafe === undefined) {
      const tree = materializeMarkdownSyntax(syntax, { range: [ordinal, ordinal + 1] });
      lowerReaderMetadata(tree);
      // A standalone Context exemption disappears before the author plan
      // is built. It keeps its syntax ordinal, so pairing the two orders
      // would shift every subsequent range and persist an incomplete tail.
      unsafe = tree.children.length !== 1;
      visitSyntaxNodes(tree, "html", () => {
        unsafe = true;
      });
      incompatibleHtml.set(payload, unsafe);
    }
    if (unsafe) return true;
  }
  return false;
}

/** Proof execution and document line placement are not source evidence. Bind
 * completed results to native author occurrences, so an insertion before an
 * unchanged excerpt preserves its identity. Any changed proof or diagnostic
 * still rejects the complete baseline before old navigation can be inherited. */
function sourceAdmissionIdentity(syntax, index, audit, diagnostics, inputDigest) {
  const lines = new Set();
  for (const row of Array.isArray(audit?.proofs) ? audit.proofs : [])
    if (Array.isArray(row)) lines.add(row[0]);
  const records = [
    ...(Array.isArray(audit?.sourceCommentFailures) ? audit.sourceCommentFailures : []),
    ...(Array.isArray(audit?.sourceProofUnverified) ? audit.sourceProofUnverified : []),
    ...(diagnostics ?? []),
  ];
  for (const row of records)
    if (row && typeof row === "object" && Object.hasOwn(row, "markdownLine")) lines.add(row.markdownLine);
  const wanted = [...lines].filter((line) => Number.isSafeInteger(line) && line > 0).sort((a, b) => a - b),
    positions = new Map();
  const breaks = /\r\n?|\n/gu;
  let line = 1,
    offset = 0,
    exhausted = false;
  for (const target of wanted) {
    while (line < target && !exhausted) {
      const next = breaks.exec(syntax.source);
      if (!next) {
        exhausted = true;
        break;
      }
      offset = breaks.lastIndex;
      line++;
    }
    if (line !== target) continue;
    const row = index.containing(offset);
    if (row) positions.set(target, [row.identity, target - row.block.position.start.line]);
  }
  const locate = (line) => (positions.has(line) ? ["unit", ...positions.get(line)] : ["unplaced", line]);
  const diagnostic = (row) => {
    if (!row || typeof row !== "object" || !Object.hasOwn(row, "markdownLine")) return row;
    const { markdownLine, ...value } = row;
    return [locate(markdownLine), value];
  };
  let evidence = null;
  if (audit != null) {
    // The admitted audit owns current verification authority. Its execution
    // recipe includes the whole Markdown digest, while this dependency owns
    // only the completed source facts and their author occurrences.
    const { inputDigest: proofInput, ...result } = sourceExcerptFacts(audit);
    evidence = [
      proofInput === inputDigest,
      proofInput === inputDigest ? null : proofInput,
      {
        ...result,
        ...(Array.isArray(result.proofs)
          ? {
              proofs: result.proofs.map((row) =>
                Array.isArray(row) && row.length === 2 ? [locate(row[0]), row[1]] : row,
              ),
            }
          : {}),
        ...(Array.isArray(result.sourceCommentFailures)
          ? { sourceCommentFailures: result.sourceCommentFailures.map(diagnostic) }
          : {}),
        ...(Array.isArray(result.sourceProofUnverified)
          ? { sourceProofUnverified: result.sourceProofUnverified.map(diagnostic) }
          : {}),
      },
    ];
  }
  return digest(canonical([evidence, (diagnostics ?? []).map(diagnostic)]));
}

/** The stored cursor and native session compare exactly the same current
 * semantic inputs. Neither checkpoint storage nor edit eligibility is a fact. */
export function documentUnitDependencies(syntax, index, environment, options) {
  const regions = options.blockRegions;
  return digest(
    canonical([
      Object.entries(environment.request.inputs)
        .filter(([name]) => name !== "document")
        .map(([name, value]) => [name, value.present, value.digest]),
      environment.request.capabilities,
      regions.unitDirectoryKey,
      regions.regionKey ?? null,
      regions.codeKey ?? null,
      regions.analysisKey ?? null,
      regions.semanticPage ?? null,
      sourceAdmissionIdentity(
        syntax,
        index,
        options.sourceExcerptAudit,
        options.sourceDiagnostics,
        environment.request.inputs.document.digest,
      ),
    ]),
  );
}

/** A plan owns accepted unit results, not a second parser or renderer.
 * A trial can replace a closed unit through the regular pass pipeline. It is
 * published only by the enclosing accepted DocumentCompilerSession generation. */
export class DocumentUnitState {
  #current = null;
  #candidate = null;
  #sources = null;
  #sourceCandidate = null;
  #demandTail = Promise.resolve();
  #cold = null;
  #restoration = null;
  fork() {
    const trial = new DocumentUnitState();
    trial.#current = this.#current;
    trial.#sources = this.#sources;
    trial.#restoration = this.#restoration;
    return trial;
  }
  accept() {
    if (this.#candidate) {
      const { inputChanges, ...accepted } = this.#candidate;
      // The source trial has committed before this method. Mutate only the
      // session-owned reverse index, never an exposed generation or its tree.
      accepted.inputIndex?.advance(accepted.units, inputChanges);
      this.#current = accepted;
    }
    if (this.#sourceCandidate) this.#sources = this.#sourceCandidate;
    this.#candidate = null;
    this.#sourceCandidate = null;
    this.#restoration = null;
  }
  clear() {
    this.#current = null;
    this.#candidate = null;
    this.#sources = null;
    this.#sourceCandidate = null;
    this.#cold = null;
    this.#restoration = null;
  }
  /** The accepted producer already owns preparation references for unchanged
   * occurrences. Page demand still authenticates their current CAS closure.
   * Resolve through both persistent orders; equal content alone is not an owner. */
  preparedBlocks(document, analysisKey, fallback) {
    const base = this.#current,
      native = nativeContributionTree(document);
    if (
      !base ||
      base.result.semanticDocument !== document ||
      native?.index !== nativeSyntaxIndex(base.syntax)
    )
      return fallback;
    return Object.freeze({
      get: (body, part, partIndex) => {
        // Keep the invocation's freshly produced references authoritative. The
        // accepted order only supplies products omitted by a scoped compilation.
        const provided = fallback?.get(body, part, partIndex);
        if (provided) return provided;
        if (
          this.#current !== base ||
          part?.kind !== "block" ||
          part.body !== body ||
          !Number.isSafeInteger(partIndex) ||
          partIndex < 0 ||
          partIndex >= (native.root?.count ?? 0)
        )
          return undefined;
        let node = native.root,
          index = partIndex,
          authorOrdinal = 0;
        while (node.left) {
          if (index < node.left.count) node = node.left;
          else {
            index -= node.left.count;
            authorOrdinal += node.left.ordinalSpan;
            node = node.right;
          }
        }
        const record = node.value;
        if (record.content !== part || !record.relative) return undefined;
        authorOrdinal += node.ordinalSpan;
        const row = at(base.units, authorOrdinal),
          author = native.index.at(authorOrdinal),
          entry = row?.entry,
          prepared = entry?.prepared;
        if (
          row?.partIndex !== partIndex ||
          !author ||
          row.publicUnit?.occurrence !== base.result.documentPlan.document + "#unit-" + author.identity ||
          record.occurrence !== author.identity + ":" + record.relative.start.offset ||
          prepared?.key !== analysisKey ||
          prepared.engine !== process.versions.v8 ||
          prepared.reference.analysisKey !== analysisKey ||
          canonical(deliveryContent(entry.block)) !== canonical(part)
        )
          return undefined;
        return prepared.reference;
      },
    });
  }
  releaseForDemand() {
    const base = this.#current,
      publication = base?.planPublication,
      reference = base?.result.draftDocument;
    if (!publication?.reference || !reference) return;
    this.#cold = {
      ...publication,
      root: publication.reference.root,
      reference,
      plan: base.result.documentPlan,
    };
    releaseDocumentPlanTree(base.result.documentPlan);
    releaseCapturedDemandPlan(reference);
    this.#current = null;
    this.#sources = null;
  }
  resolveSources(syntax, metadata, compute, onWork) {
    const index = nativeSyntaxIndex(syntax),
      base = this.#sources;
    const delta = base && syntaxUnitDelta(base.syntax, syntax);
    let unaffected = Boolean(
      index &&
      base &&
      base.metadata === metadata &&
      delta &&
      (metadata == null || isCertifiedImmutable(metadata)) &&
      !base.origin.diagnostics.length,
    );
    const owners = unaffected ? base.owners.apply(delta, onWork) : null;
    unaffected &&= Boolean(owners);
    if (unaffected) {
      const previous = nativeSyntaxIndex(base.syntax);
      const removed = [...previous.entries(delta.from, delta.from + delta.removed)].map(
        (row) => row.block.stored.node,
      );
      const inserted = [...index.entries(delta.from, delta.from + delta.inserted)].map(
        (row) => row.block.stored.node,
      );
      // Heading text preserves the Context/excerpt boundary. Adding/removing
      // a boundary or any code fence can instead select a different excerpt.
      const headingText =
        removed.length === 1 &&
        inserted.length === 1 &&
        removed[0].type === "heading" &&
        inserted[0].type === "heading";
      const pending = [...removed, ...inserted];
      while (unaffected && pending.length) {
        const node = pending.pop();
        if (node.type === "code" || (node.type === "heading" && !headingText)) unaffected = false;
        if (node.children) pending.push(...node.children);
      }
    }
    if (unaffected) {
      const plan = relocateSourceProjection(base.origin, syntax.source, base.index, index, onWork, owners);
      this.#sourceCandidate = { ...base, syntax, owners, projection: plan };
      onWork?.({ sourceProjectionReused: 1, sourceProjectionEntriesAnalyzed: 0 });
      return plan;
    }
    const plan = compute();
    this.#sourceCandidate = null;
    const origin =
      index && (metadata == null || isCertifiedImmutable(metadata)) ? captureSourceProjection(plan) : null;
    if (origin) {
      const members = new Set();
      for (const unit of origin.units)
        for (const node of [unit.node, unit.excerpt])
          if (node) {
            const row = index.containing(node.position.start.offset);
            if (!row) {
              this.#sourceCandidate = null;
              return plan;
            }
            members.add(row.ordinal);
          }
      this.#sourceCandidate = {
        syntax,
        metadata,
        origin,
        index,
        owners: SourceOwnerIndex.capture(members),
        projection: plan,
      };
    }
    onWork?.({ sourceProjectionReused: 0, sourceProjectionEntriesAnalyzed: plan.units.length });
    return plan;
  }
  /** A host supplies the prior successful artifact and its exact accepted
   * syntax generation. These are references, never transferred certificates. */
  restoreBaseline({ artifact, sourceDigest, syntax }) {
    if (
      this.#current ||
      !nativeSyntaxIndex(syntax) ||
      !/^[a-f0-9]{64}$/u.test(artifact ?? "") ||
      !/^[a-f0-9]{64}$/u.test(sourceDigest ?? "")
    )
      return false;
    this.#restoration = { artifact, sourceDigest, syntax };
    return true;
  }
  async #restore(dependencies, environment, options) {
    const baseline = this.#restoration;
    this.#restoration = null;
    if (!baseline) return;
    const work = unitPlanWork(),
      started = performance.now(),
      store = new ContentStore(options.blockRegions.cacheRoot);
    let restored = false;
    try {
      if (digest(baseline.syntax.source) !== baseline.sourceDigest) return;
      const readOptions = {
        sourceDigest: baseline.sourceDigest,
        commentReview: options.commentReview,
        signal: options.signal,
        onWork: (event) => options.onWork?.(event),
      };
      const header = await readDocumentArtifact(store, baseline.artifact, {
        ...readOptions,
        references: false,
      });
      if (!header.documentPlanReference) return;
      const directory = await openDocumentPlanReference(store, header.documentPlanReference, {
        signal: options.signal,
        work,
      });
      const identity = directory.header.baseline,
        index = nativeSyntaxIndex(baseline.syntax);
      if (
        !identity ||
        identity.generation !== baseline.sourceDigest ||
        identity.dependencies !== dependencies ||
        directory.header.document !== environment.request.document ||
        directory.count !== index.count
      )
        return;
      const value = await readDocumentArtifact(store, baseline.artifact, readOptions);
      if (!value.semanticDocument) return;
      const {
          plan,
          rows,
          order: units,
        } = await directory.completeState({ signal: options.signal, restoreOrder: true }),
        definitions = new Map();
      const values = rows.map(({ ordinal, offset, node, value: row }) => {
        const author = index.at(ordinal);
        if (
          !author ||
          row.syntaxKind !== author.block.kind ||
          row.publicUnit?.occurrence !== plan.document + "#unit-" + author.identity ||
          offset + node.gap !== author.block.position.start.offset ||
          offset + node.gap + node.length !== author.block.position.end.offset
        )
          throw Object.assign(Error("unit baseline differs from accepted syntax"), {
            code: "UNIT_PLAN_INVALID",
          });
        return row;
      });
      for (const { ordinal, block } of index.matching(["definition"]))
        if (!definitions.has(block.stored.node.identifier))
          definitions.set(block.stored.node.identifier, ordinal);
      const citations = immutable({
        citationMap: value.symbols?.citationMap ?? {},
        outputs: identity.citationOutputs,
        elapsedMs: 0,
      });
      const symbolOwnership = symbolsMatchUnits(
        value.symbols,
        units?.symbols ?? emptyUnitSymbols,
        citations.outputs,
      );
      // The durable artifact is a complete document. This state belongs to
      // compileMarkdown, whose sections precede the document-core metadata
      // envelope. Restore that producer representation before scoped lowering.
      const {
        storageVersion: _storage,
        documentPlanReference: _plan,
        version: _version,
        metadata,
        ...result
      } = value;
      result.sections = metadata.sections;
      result.documentPlan = plan;
      let demandPlan, inputIndex;
      if (options.blockRegions.developmentDraft) {
        const byPart = new Map(
          values
            .filter((row) => row.entry && row.partIndex !== undefined)
            .map((row) => [row.partIndex, row.entry]),
        );
        const parts = value.semanticDocument.parts.map((part, partIndex) => {
          if (part.kind === "literal") return part;
          const entry = byPart.get(partIndex);
          if (
            !entry ||
            entry.block.body !== part.body ||
            entry.block.utf8Bytes !== part.utf8Bytes ||
            entry.block.utf16Length !== part.utf16Length
          )
            throw Object.assign(Error("unit baseline contribution differs from its producer"), {
              code: "UNIT_PLAN_INVALID",
            });
          return {
            kind: "ready",
            result: {
              block: part,
              symbolOutputs: entry.symbolOutputs,
              symbolContexts: entry.symbolContexts,
              ...(entry.prepared?.key === options.blockRegions.analysisKey &&
              entry.prepared.engine === process.versions.v8
                ? { semanticPage: entry.prepared.reference }
                : {}),
            },
          };
        });
        demandPlan = demandContributions.capture(
          {
            version: 1,
            kind: "development-demand",
            document: plan.document,
            sourceDigest: baseline.sourceDigest,
            implementation: digest(
              canonical([
                options.blockRegions.regionKey,
                options.blockRegions.analysisKey,
                options.blockRegions.codeKey,
              ]),
            ),
            parts,
          },
          index,
          options.onWork,
        );
        delete result.semanticDocument;
        result.draftDocument = captureDemandFragment(demandPlan);
        inputIndex = new UnitInputIndex(units, options.onWork, { pendingInputs: new Set() });
      }
      options.signal?.throwIfAborted();
      this.#current = {
        syntax: baseline.syntax,
        dependencies,
        result,
        units,
        definitions,
        citations,
        symbolOwnership,
        baselineSourceDigest: baseline.sourceDigest,
        baselineArtifact: baseline.artifact,
        baselineSourceManifest: metadata.sourceManifest,
        ...(demandPlan ? { demandPlan, inputIndex } : {}),
      };
      restored = true;
    } catch (error) {
      if (
        ![
          "DOCUMENT_BASELINE_UNAVAILABLE",
          "DOCUMENT_BASELINE_INVALID",
          "UNIT_PLAN_INVALID",
          "SEMANTIC_CONTRIBUTION_INVALID",
          "CONTRIBUTION_SCOPE_UNAVAILABLE",
        ].includes(error.code)
      )
        throw error;
      options.onWork?.({ frontendPlanColdInvalid: 1 });
    } finally {
      options.onWork?.({
        ...work,
        frontendPlanColdRestored: Number(restored),
        frontendPlanColdUnitNodesRead: work.unitPlanNodesRead,
        frontendPlanColdUnitBytesRead: work.unitPlanBytesRead,
        frontendPlanColdRestoreMs: performance.now() - started,
      });
    }
  }
  async begin(syntax, environment, options) {
    const index = nativeSyntaxIndex(syntax),
      regions = options.blockRegions;
    if (
      !index ||
      !regions?.semanticIR ||
      !regions.unitDirectoryKey ||
      regions.invalidatedBodies?.length ||
      options.onWebTree ||
      options.onDomainRecords ||
      options.reviewManifest ||
      needsWholeDocument(syntax, index)
    )
      return null;
    const dependencies = documentUnitDependencies(syntax, index, environment, options);
    if (!options.force && !regions.force && !this.#current)
      await this.#restore(dependencies, environment, options);
    const base = this.#current;
    const sameRepresentation = Boolean(base?.result.draftDocument) === Boolean(regions.developmentDraft);
    const delta =
      !options.force && !regions.force && base?.dependencies === dependencies && sameRepresentation
        ? syntaxUnitDelta(base.syntax, syntax)
        : null;
    const request = {
      syntax,
      index,
      dependencies,
      generation: environment.request.inputs.document.digest,
      delta,
      base,
      cacheRoot: regions.cacheRoot,
      onWork: options.onWork,
    };
    const structural = () => {
      const scope = structuralUnitScope(request, options);
      if (!scope) return request;
      const token = captureUnitCompileScope(scope);
      return { ...request, scope: token };
    };
    if (!delta) return request;
    if (delta.removed !== 1 || delta.inserted !== 1) return structural();
    const old = at(base.units, delta.from),
      row = index.at(delta.from);
    // The admitted semantic group determines the scope. A Context and its
    // excerpt are one boundary even when the author edits only one fence.
    if (
      !old ||
      !["code", ...markdownUnitKinds].includes(row.block.kind) ||
      old.syntaxKind !== row.block.kind ||
      old.lang !== row.block.stored.node.lang
    )
      return structural();
    if (row.block.kind === "code" && ["section", "inline-app"].includes(old.lang)) return request;
    if (old.lang === "context" && old.kind !== "context-source") return request;
    // Per-unit outputs/counts were checked against the accepted whole result.
    // Legacy or non-closed symbol ownership must first take the full path.
    if (options.symbols && !base.symbolOwnership) return request;
    const from = old.groupFrom,
      to = old.groupTo,
      members = [];
    for (let ordinal = from; ordinal < to; ordinal++) {
      const value = at(base.units, ordinal);
      if (value.entry || value.allocations) {
        if (!Number.isSafeInteger(value.partIndex)) return request;
        members.push({ ordinal, value });
      }
    }
    if (!members.length) return request;
    const position = row.block.position,
      whole = base.result.documentPlan;
    const units = Array.from({ length: to - from }, (_, i) => {
      const ordinal = from + i,
        p = index.at(ordinal).block.position;
      return { ...documentPlanUnitAt(whole, ordinal), start: p.start.offset, end: p.end.offset };
    });
    const plan = captureDocumentPlan({
      version: whole.version,
      document: whole.document,
      title: whole.title,
      sections: whole.sections,
      units,
      compilationUnits: [
        { id: old.groupId, kind: old.kind, occurrences: units.map((unit) => unit.occurrence) },
      ],
    });
    const counts = new Map();
    for (const { value } of members)
      for (const allocation of value.allocations ?? value.entry.allocations)
        if (!counts.has(allocation.namespace)) counts.set(allocation.namespace, allocation.sequence - 1);
    const definitions = [];
    const references = new Set(),
      stack = [row.block.stored.node];
    while (stack.length) {
      const node = stack.pop();
      if (node.type === "linkReference" || node.type === "imageReference") references.add(node.identifier);
      if (node.children) stack.push(...node.children);
    }
    for (const identifier of references) {
      const ordinal = base.definitions.get(identifier);
      if (ordinal !== undefined) definitions.push(ordinal);
    }
    const scope = {
      from,
      to,
      changed: delta.from,
      plan,
      counts,
      definitions,
      members,
      expected: members.map(({ value }) => value.allocations ?? value.entry.allocations),
      sourcePosition: position,
      old,
      request,
    };
    const token = captureUnitCompileScope(scope);
    return { ...request, scope: token };
  }
  async persist(request, directory) {
    if (!this.#candidate || !directory) return;
    const work = directory.work;
    const objects = await directory.planWriteStore();
    const root = await persistUnitPlan(objects, this.#candidate.units, work, directory.signal);
    const reference =
      root &&
      (await bindDocumentPlanReference(
        objects,
        this.#candidate.result.documentPlan,
        this.#candidate.units,
        root,
        work,
        {
          generation: request.generation,
          dependencies: request.dependencies,
          citationOutputs: this.#candidate.citations?.outputs ?? {},
        },
        { signal: directory.signal },
      ));
    if (root) {
      this.#candidate.planPublication = {
        directory,
        generation: request.generation,
        dependencies: request.dependencies,
        reference,
      };
      this.#candidate.publicationWork = request.onWork;
      // This root owns every retained pending occurrence, including producers
      // outside a newly compiled fragment. Publish ready rows with that root,
      // rather than running the fragment's incomplete membership callback.
      if (this.#candidate.result.draftDocument) clearDemandBindings(this.#candidate.result.draftDocument);
    }
    request.onWork?.({ ...work, unitPlanRootPublished: 0 });
  }
  /** CAS preparation is private to the trial. Only the accepting caller moves
   * mutable catalogue metadata after validation and syntax persistence finish. */
  async publish() {
    const candidate = this.#candidate,
      publication = candidate?.planPublication;
    if (!publication) return;
    const { directory, generation, dependencies, reference } = publication;
    const plan = { root: reference.root, generation, dependencies };
    if (directory.commitRequested) await directory.publish({ plan });
    else
      await directory.catalogue.publishPlan(plan, {
        signal: directory.signal,
        assertCurrent: directory.assertCurrent,
      });
    candidate.publicationWork?.({ ...directory.work, unitPlanRootPublished: 1 });
    delete candidate.publicationWork;
  }
  captureRows(
    request,
    plan,
    members,
    parts,
    positionOf,
    { from = 0, to = request.index.count, partOffset = 0 } = {},
  ) {
    const positions = new Map(members.map((member) => [member.position?.start?.offset, member]));
    const partIndices = new Map(parts.map((part, i) => [positionOf(part)?.start?.offset, i + partOffset]));
    const groups = new Map();
    let groupFrom = from;
    for (const group of plan.compilationUnits) {
      const groupTo = groupFrom + group.occurrences.length;
      for (const occurrence of group.occurrences)
        groups.set(occurrence, { ...group, from: groupFrom, to: groupTo });
      groupFrom = groupTo;
    }
    const definitions = new Map();
    const rows = Array.from(request.index.entries(from, to), ({ block, gap }, i) => {
      if (block.kind === "definition" && !definitions.has(block.stored.node.identifier))
        definitions.set(block.stored.node.identifier, i + from);
      const unit = plan.units[i],
        group = groups.get(unit?.occurrence),
        member = positions.get(block.position.start.offset);
      return {
        gap: gap.length,
        length: block.position.end.offset - block.position.start.offset,
        symbols: captureUnitSymbols(member?.entry, member?.symbolContexts),
        entry: member?.entry,
        allocations: member?.allocations,
        producer: member?.producer,
        partIndex: partIndices.get(block.position.start.offset),
        input: parts[partIndices.get(block.position.start.offset) - partOffset]?.input,
        publicUnit: unit
          ? {
              occurrence: unit.occurrence,
              kind: unit.kind,
              section: unit.section,
              positioned: unit.start !== null,
            }
          : null,
        compilation:
          group?.from === i + from
            ? { id: group.id, kind: group.kind, occurrences: group.occurrences }
            : null,
        kind: group?.kind,
        groupId: group?.id,
        groupFrom: group?.from,
        groupTo: group?.to,
        syntaxKind: block.kind,
        lang: block.stored.node.lang,
      };
    });
    return { definitions, units: sequence.capture(rows), rows };
  }
  recordDemandResults(reference, results, options = {}) {
    const job = this.#demandTail.then(() => this.#recordDemandResults(reference, results, options));
    this.#demandTail = job.catch(() => {});
    return job;
  }
  async #recordDemandResults(
    reference,
    results,
    { signal, assertCurrent: assertAccepted, demandOccurrences } = {},
  ) {
    signal?.throwIfAborted();
    assertAccepted?.();
    if (this.#cold)
      return this.#recordColdDemand(reference, results, { signal, assertAccepted, demandOccurrences });
    const base = this.#current;
    if (!base?.demandPlan || base.result.draftDocument !== reference) return;
    const replacements = [],
      producedEntries = [];
    let units = base.units;
    for (const { input, result } of results)
      for (const [partIndex, ordinal] of base.inputIndex.get(input) ?? []) {
        const current = [...demandContributions.contributions(base.demandPlan, partIndex, partIndex + 1)][0]
          .part;
        if (current.kind !== "pending" || current.input !== input) continue;
        const part = positionDemandPart({ kind: "ready", result }, demandPosition(current));
        replacements.push({ partIndex, ordinal, part });
        const row = at(units, ordinal),
          directory = base.planPublication?.directory;
        const entry =
          directory && row.producer
            ? await directory.record(
                {
                  key: row.producer.key,
                  ordinal: row.producer.ordinal,
                  allocations: row.allocations ?? [],
                },
                part.result,
                row.producer.context,
              )
            : row.entry;
        if (directory && row.producer && entry)
          producedEntries.push({ entry, ordinal: row.producer.ordinal });
        units = sequence.replace(units, ordinal, {
          ...row,
          entry,
          input: undefined,
          producer: undefined,
          symbols: captureUnitSymbols(result, row.symbols.contexts),
        });
      }
    if (replacements.length) {
      const work = unitPlanWork(),
        publication = base.planPublication;
      const assertCurrent = () => {
        signal?.throwIfAborted();
        assertAccepted?.();
        if (this.#current !== base) throw new DOMException("superseded unit model publication", "AbortError");
        publication?.directory.assertCurrent?.();
      };
      if (publication) {
        const { directory, generation, dependencies } = publication;
        assertCurrent();
        if (producedEntries.length)
          await directory.catalogue.publishProduced(producedEntries, { signal, assertCurrent });
        const objects = await directory.planWriteStore();
        const root = await persistUnitPlan(objects, units, work, signal);
        assertCurrent();
        await directory.catalogue.publishPlan({ root, generation, dependencies }, { signal, assertCurrent });
        await bindDocumentPlanReference(
          objects,
          base.result.documentPlan,
          units,
          root,
          work,
          {
            generation,
            dependencies,
            citationOutputs: base.citations?.outputs ?? {},
          },
          { signal },
        );
      }
      assertCurrent();
      base.inputIndex.advance(units);
      for (const { input } of results) base.inputIndex.complete(input);
      this.#current = {
        ...base,
        units,
        demandPlan: demandContributions.replace(
          base.demandPlan,
          nativeSyntaxIndex(base.syntax),
          replacements,
        ),
      };
      return {
        ...publication?.directory.work,
        ...work,
        unitPlanDemandRowsAccepted: replacements.length,
        unitPlanRootPublished: Number(Boolean(publication)),
      };
    }
  }
  async #recordColdDemand(reference, results, { signal, assertAccepted, demandOccurrences }) {
    const base = this.#cold;
    if (base.reference !== reference) return;
    if (typeof demandOccurrences !== "function")
      throw Error("cold model acceptance requires frozen producer occurrences");
    const { directory } = base,
      work = { ...unitPlanWork(), unitPlanDemandDerivedRows: 0 };
    const objects = await directory.planWriteStore({ root: base.root }),
      reader = new UnitPlanReader(objects, base.root, work),
      updates = [],
      memo = [];
    const assertCurrent = () => {
      signal?.throwIfAborted();
      assertAccepted?.();
      if (this.#cold !== base) throw new DOMException("superseded cold model", "AbortError");
      directory.assertCurrent?.();
    };
    for (const { input, result } of results)
      for (const { part } of await demandOccurrences(input)) {
        assertCurrent();
        const position = demandPosition(part);
        // Generated section overviews are Web regions, without their own author
        // occurrence. captureRows never assigns them a source-model input. The
        // retained path likewise has no UnitInputIndex row to accept for them.
        if (position == null) {
          work.unitPlanDemandDerivedRows++;
          continue;
        }
        const ordinal = await reader.ordinalAtOffset(position?.start?.offset, signal);
        if (ordinal === null) throw Error("pending producer has no stored model occurrence");
        const [row] = await reader.range(ordinal, ordinal + 1, signal),
          producer = row.value.producer;
        if (row.value.input === undefined) continue;
        if (row.value.input !== input || !producer)
          throw Error("pending producer differs from stored model occurrence");
        const placed = positionDemandPart({ kind: "ready", result }, position).result;
        const entry = await directory.record(
          { ...producer, allocations: row.value.allocations ?? [] },
          placed,
          producer.context,
        );
        updates.push({ ordinal, input, entry });
        memo.push({ entry, ordinal: producer.ordinal });
      }
    if (!updates.length)
      return { ...work, unitPlanColdAcceptance: 1, unitPlanDemandRowsAccepted: 0, unitPlanRootPublished: 0 };
    const root = await reader.acceptProduced(updates, signal);
    assertCurrent();
    await directory.catalogue.publishProduced(memo, { signal, assertCurrent });
    assertCurrent();
    await directory.catalogue.publishPlan(
      { root, generation: base.generation, dependencies: base.dependencies },
      { signal, assertCurrent },
    );
    assertCurrent();
    await advanceDocumentPlanRoot(objects, base.plan, root, { assertCurrent, signal });
    this.#cold = { ...base, root };
    return {
      ...directory.work,
      ...work,
      unitPlanColdAcceptance: 1,
      unitPlanDemandRowsAccepted: updates.length,
      unitPlanRootPublished: 1,
    };
  }
  retainedCitations(request, sourcePlan) {
    if (
      !request?.scope ||
      !request.base.citations ||
      this.#sourceCandidate?.origin !== this.#sources?.origin ||
      this.#sourceCandidate?.projection !== sourcePlan
    )
      return null;
    const scope = unitCompileScope(request.scope);
    const oldIndex = nativeSyntaxIndex(request.base.syntax),
      oldFrom = scope.oldFrom ?? scope.from,
      oldTo = scope.oldTo ?? scope.to;
    const before = request.base.syntax.source.slice(
      oldIndex.at(oldFrom).block.position.start.offset,
      oldIndex.at(oldTo - 1).block.position.end.offset,
    );
    const after = request.syntax.source.slice(
      request.index.at(scope.from).block.position.start.offset,
      request.index.at(scope.to - 1).block.position.end.offset,
    );
    request.onWork?.({ frontendCitationObservationChars: before.length + after.length });
    if (canonical([...scanSourceCitations([before])]) !== canonical([...scanSourceCitations([after])]))
      return null;
    request.onWork?.({ frontendCitationPreparationReused: 1 });
    return request.base.citations;
  }
  captureCitations(request, result) {
    if (request && result) request.citations = immutable({ ...structuredClone(result), elapsedMs: 0 });
  }
  citationFactsUnchanged(request, after) {
    const before = request.base?.result.symbols;
    if (!before || !after) return !before && !after;
    const facts = (value) => [value.citations, value.citationMap, value.citationDiagnostics];
    return canonical(facts(before)) === canonical(facts(after));
  }
  symbolsUnchanged(request, result) {
    if (!request.scope) return true;
    const before = request.base.result.symbols,
      after = result.symbols;
    if (!before && !after) return true;
    if (!before || !after || !request.base.symbolOwnership) return false;
    // Citation preparation covers the whole captured document even for a local
    // lowering. New targets/diagnostics require replacing the document fact;
    // never keep a stale citation map just to preserve a local compilation.
    return this.citationFactsUnchanged(request, after);
  }

  async captureSplice(request, result, entries, planning) {
    const scope = unitCompileScope(request.scope),
      base = request.base,
      draft = Boolean(result.draftDocument);
    const fragment = draft ? capturedDemandPlan(result.draftDocument) : result.semanticDocument;
    const produced = draft ? planning : entries;
    if (
      !fragment ||
      !produced ||
      result.headings?.length ||
      canonical(produced.flatMap((value) => value.allocations)) !== canonical(scope.expected.flat())
    )
      return false;
    const isBody = (part) => (draft ? part.kind !== "literal" : part.kind === "block");
    const first = fragment.parts.findIndex(isBody),
      last = fragment.parts.findLastIndex(isBody);
    if (first < 0 || fragment.parts.some((part) => part.kind === "literal" && part.text.trim())) return false;
    const parts = fragment.parts.slice(first, last + 1),
      positionOf = draft ? demandPosition : (part) => part.sourcePosition;
    const family = draft ? demandContributions : semanticContributionFamily;
    const before = draft ? base.demandPlan : base.result.semanticDocument;
    if (!before || !family.has(before)) return false;
    const partFrom = scope.members[0].value.partIndex,
      partTo = scope.members.at(-1).value.partIndex + 1;
    for (const { part } of family.contributions(before, partFrom, partTo))
      if (part.kind === "literal" && part.text.trim()) return false;
    const patch = parts.map((part) => ({
      part,
      ordinal: request.index.containing(positionOf(part)?.start?.offset)?.ordinal,
    }));
    let documentPlan;
    try {
      documentPlan = spliceDocumentPlanUnits(
        base.result.documentPlan,
        scope.oldFrom,
        scope.oldTo - scope.oldFrom,
        scope.plan,
        request.index.at(scope.to)?.block.position.start.offset,
        (count) => request.onWork?.({ documentPlanCompatibilityRows: count }),
      );
    } catch (error) {
      if (error.code === "DOCUMENT_PLAN_SCOPE_UNAVAILABLE") return false;
      throw error;
    }
    const shift = scope.to - scope.from - (scope.oldTo - scope.oldFrom);
    const contributions = family.splice(
      before,
      request.index,
      {
        from: partFrom,
        removed: partTo - partFrom,
        parts: patch,
        syntaxShift: shift,
      },
      request.onWork,
      draft ? { sourceDigest: fragment.sourceDigest } : {},
    );
    const members = draft
      ? planning.map((item) => ({
          entry: item.entry,
          allocations: item.allocations,
          producer: item.producer,
          position: item.sourcePosition,
          symbolContexts: item.symbolContexts,
        }))
      : entries.map((entry) => ({ entry, position: entry.block.sourcePosition }));
    const { rows } = this.captureRows(request, scope.plan, members, parts, positionOf, {
      from: scope.from,
      to: scope.to,
      partOffset: partFrom,
    });
    const units = sequence.splice(base.units, scope.oldFrom, scope.oldTo - scope.oldFrom, rows, {
      partShift: parts.length - (partTo - partFrom),
      followingGap: request.index.at(scope.to)?.gap.length,
    });
    let combined = { ...base.result, documentPlan };
    if (draft)
      combined.draftDocument = await rebaseDemandPlan(
        new ContentStore(request.cacheRoot),
        result.draftDocument,
        contributions,
        { onWork: request.onWork },
      );
    else combined.semanticDocument = contributions;
    if (base.symbolOwnership)
      combined.symbols = symbolsFromUnits(
        result.symbols,
        units.symbols,
        request.citations?.outputs,
        request.onWork,
      );
    const definitions = new Map(
      [...base.definitions].map(([name, ordinal]) => [
        name,
        ordinal >= scope.oldTo ? ordinal + shift : ordinal,
      ]),
    );
    const inputChanges = draft
      ? [
          ...scope.members.map(({ ordinal, value }) => ({
            beforeInput: value.input,
            oldOrdinal: ordinal,
            ordinal,
          })),
          ...patch
            .filter(({ part }) => part.kind === "pending")
            .map(({ part, ordinal }) => ({ after: part, ordinal })),
        ]
      : [];
    this.#candidate = {
      ...base,
      syntax: request.syntax,
      dependencies: request.dependencies,
      result: combined,
      units,
      definitions,
      citations: request.citations,
      inputChanges,
      ...(draft ? { demandPlan: contributions } : {}),
    };
    if (!draft) {
      // This is a local handoff from the successful normal scope producer.
      // Its consumer still authenticates the prior page and selected CAS paths;
      // no native article/preparation authority crosses this boundary.
      const selected = [...family.contributions(before, partFrom, partTo)].map(({ part }) => part);
      const records = family.native(contributions),
        occurrence = (index) => {
          let node = records.root;
          while (node?.left) {
            if (index < node.left.count) node = node.left;
            else {
              index -= node.left.count;
              node = node.right;
            }
          }
          return node?.value.occurrence;
        };
      const oldSourceDigest = digest(base.syntax.source);
      captureStoredParagraphPageEdit(this, documentPlan.document, {
        kind: "range",
        oldSourceDigest,
        newSourceDigest: request.generation,
        ...(base.baselineSourceDigest === oldSourceDigest
          ? {
              oldDocumentArtifact: base.baselineArtifact,
              oldSourceManifest: base.baselineSourceManifest,
            }
          : {}),
        from: partFrom,
        before: Object.freeze(selected),
        after: immutable(
          parts.map((part, index) => ({
            part: structuredClone(part),
            occurrence: occurrence(partFrom + index),
          })),
        ),
      });
    }
    request.onWork?.({
      frontendPlanStructuralUnits: scope.to - scope.from,
      frontendPlanRemovedUnits: scope.oldTo - scope.oldFrom,
    });
    return combined;
  }

  async captureDraft(request, result, planning) {
    const plan = capturedDemandPlan(result.draftDocument);
    if (!plan || !demandContributions.has(plan) || !planning) return;
    let combined,
      units,
      definitions,
      demandPlan = plan,
      inputIndex,
      inputChanges = [];
    if (request.scope) {
      const scope = unitCompileScope(request.scope);
      if (
        planning.length !== scope.members.length ||
        canonical(planning.map((item) => item.allocations)) !== canonical(scope.expected) ||
        result.headings?.length
      )
        return false;
      const body = plan.parts.filter((part) => part.kind !== "literal");
      if (
        body.length !== scope.members.length ||
        plan.parts.some((part) => part.kind === "literal" && part.text.trim())
      )
        return false;
      const base = request.base.demandPlan;
      if (!base || !demandContributions.has(base)) return false;
      inputIndex = request.base.inputIndex;
      inputChanges = scope.members.map(({ ordinal, value }, i) => ({
        beforeInput: value.input,
        after: body[i],
        partIndex: value.partIndex,
        ordinal,
      }));
      const contributions = demandContributions.replace(
        base,
        request.index,
        scope.members.map(({ ordinal, value }, i) => ({
          partIndex: value.partIndex,
          ordinal,
          part: body[i],
        })),
        request.onWork,
        { sourceDigest: plan.sourceDigest },
      );
      demandPlan = contributions;
      const draftDocument = await rebaseDemandPlan(
        new ContentStore(request.cacheRoot),
        result.draftDocument,
        contributions,
        { onWork: request.onWork },
      );
      const documentPlan = relocateDocumentPlanUnit(
        request.base.result.documentPlan,
        scope.changed,
        scope.sourcePosition.start.offset,
        scope.sourcePosition.end.offset,
        (count) => request.onWork?.({ documentPlanCompatibilityRows: count }),
      );
      combined = { ...request.base.result, draftDocument, documentPlan };
      units = request.base.units;
      for (const [i, { ordinal, value }] of scope.members.entries())
        units = sequence.replace(units, ordinal, {
          ...value,
          entry: planning[i].entry,
          allocations: planning[i].allocations,
          producer: planning[i].producer,
          input: body[i].input,
          symbols: captureUnitSymbols(planning[i].entry, planning[i].symbolContexts),
        });
      const edited = at(units, scope.changed);
      units = sequence.replace(units, scope.changed, {
        ...edited,
        gap: request.index.at(scope.changed).gap.length,
        length: scope.sourcePosition.end.offset - scope.sourcePosition.start.offset,
      });
      definitions = request.base.definitions;
    } else {
      ({ units, definitions } = this.captureRows(
        request,
        result.documentPlan,
        planning.map((item) => ({
          entry: item.entry,
          allocations: item.allocations,
          producer: item.producer,
          position: item.sourcePosition,
          symbolContexts: item.symbolContexts,
        })),
        plan.parts,
        demandPosition,
      ));
      inputIndex = new UnitInputIndex(units, request.onWork);
      const { draftDocument, documentPlan, ...other } = result;
      combined = {
        ...immutable(structuredClone(other)),
        draftDocument,
        documentPlan: captureDocumentPlan(documentPlan),
      };
    }
    const symbolOwnership = request.scope
      ? request.base.symbolOwnership
      : symbolsMatchUnits(result.symbols, units?.symbols ?? emptyUnitSymbols, request.citations?.outputs);
    if (symbolOwnership)
      combined = {
        ...combined,
        symbols: symbolsFromUnits(result.symbols, units.symbols, request.citations?.outputs, request.onWork),
      };
    this.#candidate = {
      syntax: request.syntax,
      dependencies: request.dependencies,
      result: combined,
      units,
      definitions,
      demandPlan,
      inputIndex,
      inputChanges,
      citations: request.citations,
      symbolOwnership,
    };
    return combined;
  }
  async capture(request, result, entries, planning) {
    if (!request || !result.documentPlan) return;
    if (!this.symbolsUnchanged(request, result)) return false;
    if (request.scope && result.symbols) {
      const owned = result.draftDocument
        ? planning?.map((item) => captureUnitSymbols(item.entry, item.symbolContexts))
        : entries?.map((entry) => captureUnitSymbols(entry));
      if (!owned) return false;
      const summary = owned.reduce(joinUnitSymbols, emptyUnitSymbols);
      request.onWork?.({ frontendSymbolOwnershipUnits: owned.length });
      if (!symbolsMatchUnits(result.symbols, summary, request.citations?.outputs)) return false;
    }
    if (request.scope && unitCompileScope(request.scope).structural)
      return this.captureSplice(request, result, entries, planning);
    if (result.draftDocument) return this.captureDraft(request, result, planning);
    if (!result.semanticDocument) return;
    if (request.scope) {
      const scope = unitCompileScope(request.scope);
      if (
        entries?.length !== scope.members.length ||
        canonical(entries.map((entry) => entry.allocations)) !== canonical(scope.expected)
      )
        return false;
      // Scoped execution cannot silently create a document-level heading.
      if (result.headings?.length) return false;
      const body = result.semanticDocument.parts.filter((part) => part.kind === "block");
      const literal = result.semanticDocument.parts.filter((part) => part.kind === "literal");
      if (body.length !== scope.members.length || literal.some((part) => part.text.trim())) return false;
      const position = scope.sourcePosition;
      const semanticDocument = replaceSemanticContributions(
        request.base.result.semanticDocument,
        request.index,
        scope.members.map(({ ordinal, value }, i) => ({
          partIndex: value.partIndex,
          ordinal,
          part: body[i],
        })),
        request.onWork,
      );
      const documentPlan = request.base.result.documentPlan;
      const observe = request.onWork;
      const updatedPlan = relocateDocumentPlanUnit(
        documentPlan,
        scope.changed,
        scope.sourcePosition.start.offset,
        scope.sourcePosition.end.offset,
        (count) => observe?.({ documentPlanCompatibilityRows: count }),
      );
      let combined = { ...request.base.result, semanticDocument, documentPlan: updatedPlan };
      let units = request.base.units;
      for (const [i, { ordinal, value }] of scope.members.entries())
        units = sequence.replace(units, ordinal, {
          ...value,
          entry: entries[i],
          input: body[i].input,
          symbols: captureUnitSymbols(entries[i]),
        });
      const edited = at(units, scope.changed);
      units = sequence.replace(units, scope.changed, {
        ...edited,
        gap: request.index.at(scope.changed).gap.length,
        length: position.end.offset - position.start.offset,
      });
      if (request.base.symbolOwnership)
        combined = {
          ...combined,
          symbols: symbolsFromUnits(
            result.symbols,
            units.symbols,
            request.citations?.outputs,
            request.onWork,
          ),
        };
      this.#candidate = {
        syntax: request.syntax,
        dependencies: request.dependencies,
        result: combined,
        definitions: request.base.definitions,
        units,
        citations: request.citations,
        symbolOwnership: request.base.symbolOwnership,
      };
      return combined;
    }
    const { units, definitions } = this.captureRows(
      request,
      result.documentPlan,
      (entries ?? []).map((entry) => ({ entry, position: entry.block.sourcePosition })),
      result.semanticDocument.parts,
      (part) => (part.kind === "block" ? part.sourcePosition : null),
    );
    const { documentPlan, ...output } = result;
    const frozen = { ...immutable(structuredClone(output)), documentPlan: captureDocumentPlan(documentPlan) };
    let contributions;
    try {
      contributions = captureSemanticContributions(frozen.semanticDocument, request.index, request.onWork);
    } catch (error) {
      if (error.code !== "CONTRIBUTION_SCOPE_UNAVAILABLE") throw error;
      request.onWork?.({ frontendContributionUnavailable: 1 });
      this.#candidate = null;
      return result;
    }
    const symbolOwnership = symbolsMatchUnits(
      result.symbols,
      units?.symbols ?? emptyUnitSymbols,
      request.citations?.outputs,
    );
    this.#candidate = {
      syntax: request.syntax,
      dependencies: request.dependencies,
      result: {
        ...frozen,
        semanticDocument: contributions,
        ...(symbolOwnership
          ? {
              symbols: symbolsFromUnits(
                result.symbols,
                units.symbols,
                request.citations?.outputs,
                request.onWork,
              ),
            }
          : {}),
      },
      definitions,
      units,
      citations: request.citations,
      symbolOwnership,
    };
    return this.#candidate.result;
  }
}
