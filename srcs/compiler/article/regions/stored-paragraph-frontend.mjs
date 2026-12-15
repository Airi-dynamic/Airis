/** Cold-worker edit adapter over the existing syntax/occurrence codecs. It
 * authenticates its own old bytes and CURRENT fragment; host hints, wire roots
 * and old success records never manufacture native parser/page authority. */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { canonical } from "../../storage/content-identity.mjs";
import {
  unchangedAuthoredCodeForParagraph,
  sourceParagraphBaseline,
  sourceParagraphInsertion,
} from "./authored-paragraph-reuse.mjs";
import {
  openSyntaxObjectStore,
  corruptSyntaxStore,
  busySyntaxStore,
} from "../../document/syntax/syntax-object-store.mjs";
import { openStoredSyntax, syntaxStoreWork } from "../../document/syntax/markdown-syntax-store.mjs";
import { parseMarkdownSyntax } from "../../document/syntax/markdown-syntax.mjs";
import {
  createParagraphDocumentSyntax,
  createProseInsertionDocumentSyntax,
} from "../../document/syntax/document-syntax.mjs";
import { readProseInsertion } from "../../document/syntax/prose-range.mjs";
import { compilationGroups } from "../../document/document-plan.mjs";
import { readDocumentArtifact } from "../../document/input/document-cache.mjs";
import { openDocumentPlanReference, UnitPlanReader, unitPlanWork } from "../units/persistent-unit-plan.mjs";
import { openUnitPlanStore } from "../../storage/storage-access.mjs";
import { openContributions } from "../../semantic/article/semantic-contribution-store.mjs";
import { deliveryContent } from "../../semantic/article/semantic-contributions.mjs";
import { restoreClosedSourceContextProjection } from "../../source/bindings/source-context-binding-facts.mjs";
import { readSourceProofProjection } from "../../source/verification/source-proof-storage.mjs";
import { sourceExcerptFacts } from "../../source/verification/source-evidence-facts.mjs";
import { captureCompileOptions, prepareCompileRequest } from "../../execution/compile-request.mjs";
import { captureDocumentInlineAppInputs } from "../../document/domain/inline-app-artifacts.mjs";
import { documentUnitDependencies } from "../units/document-unit-state.mjs";
import { captureUnitCompileScope } from "../units/unit-compile-scope.mjs";
import { emptyUnitSymbols, symbolsMatchUnits } from "../../symbols/reader/unit-symbol-contributions.mjs";
import { captureDocumentPlan } from "../../kernel/document-runtime.mjs";
import { captureStoredDocumentResult } from "../catalog/stored-document-result.mjs";
import { captureStoredParagraphPageEdit } from "./stored-paragraph-page-edit.mjs";
import { lowerReaderMetadata } from "../../../plugins/markdown/remark-doc-cleanup.mjs";
import { visitSyntaxNodes } from "../../document/syntax/syntax-observation.mjs";
import { captureLocalImageInputs } from "../../../plugins/markdown/remark-local-images.mjs";

const unavailable = () =>
  Object.assign(Error("stored paragraph scope is unavailable"), { code: "STORED_PARAGRAPH_UNAVAILABLE" });
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const fields = (value, names) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((name) => names.includes(name));
const recoverable = (error) =>
  corruptSyntaxStore(error) ||
  busySyntaxStore(error) ||
  [
    "ENOENT",
    "ENOTDIR",
    "INVALID_ACQUISITION_PROOF",
    "STORED_PARAGRAPH_UNAVAILABLE",
    "DOCUMENT_BASELINE_UNAVAILABLE",
    "DOCUMENT_BASELINE_INVALID",
    "UNIT_PLAN_INVALID",
    "SEMANTIC_CONTRIBUTION_INVALID",
    "UNIT_DIRECTORY_COMPATIBILITY",
    "BLOCK_COMPATIBILITY",
  ].includes(error?.code);

/** No caller can nominate image facts before the same invocation compared all
 * current compile dependencies and its actually consumed source-admission rows. */
class StoredParagraphTrial {
  constructor(value) {
    Object.assign(this, value);
  }
  imageDependencies(source) {
    return source === this.source ? this.base.metadata.imageDependencies : undefined;
  }
  resolveSources() {
    return this.sourcePlan;
  }
  async begin(_syntax, environment, options) {
    if (
      environment.request.document !== this.document ||
      documentUnitDependencies({ source: this.source }, this.index, environment, options) !==
        this.dependencies
    )
      throw unavailable();
    return { scope: this.scope, generation: this.generation, dependencies: this.dependencies };
  }
  retainedCitations() {
    return this.citations;
  }
  captureCitations() {}
  citationFactsUnchanged(_request, after) {
    return canonical(after.outputs) === canonical(this.citations.outputs);
  }
  async capture(_request, result, entries) {
    if (this.insertion) return this.captureInsertion(result, entries);
    const parts = result.semanticDocument?.parts;
    if (
      !parts ||
      result.headings?.length ||
      entries?.length !== 1 ||
      canonical(entries[0].allocations) !== canonical(this.row.value.entry.allocations) ||
      Object.keys(entries[0].symbolOutputs).length ||
      (entries[0].symbolContexts ?? 0) !== 0 ||
      (result.symbols && !symbolsMatchUnits(result.symbols, emptyUnitSymbols, this.citations.outputs))
    )
      throw unavailable();
    const body = parts.filter((part) => part.kind === "block");
    if (
      body.length !== 1 ||
      parts.some((part) => part.kind === "literal" && part.text.trim()) ||
      canonical(body[0].sourcePosition) !== canonical(this.position)
    )
      throw unavailable();
    this.pagePart = body[0];
    const contributions = await this.contributions.replaceParagraph(
      {
        partIndex: this.row.value.partIndex,
        ordinal: this.ordinal,
        identity: this.identity,
        position: this.position,
        delta: this.delta,
        part: body[0],
      },
      { signal: this.signal },
    );
    const objects =
      this.planHeader.version === 4 ||
      (this.planHeader.version === 5 && this.planHeader.objects !== undefined)
        ? await openUnitPlanStore(this.store.root, this.planHeader.objects, {
            write: true,
            signal: this.signal,
            headerStore: this.store,
          })
        : this.store;
    const root = await new UnitPlanReader(
      objects,
      this.base.documentPlanReference.root,
      this.planWork,
    ).replaceParagraph(
      this.ordinal,
      this.position.end.offset - this.position.start.offset,
      entries[0],
      this.signal,
    );
    const header = {
      ...this.planHeader,
      baseline: { ...this.planHeader.baseline, generation: this.generation },
    };
    const documentPlanReference = {
      version: header.version,
      root,
      header: await this.store.put(canonical(header)),
    };
    this.signal?.throwIfAborted();
    this.environment.assertCurrent();
    this.nextPlan = documentPlanReference;
    const {
      storageVersion: _storage,
      semanticContributions: _parts,
      documentPlanReference: _plan,
      metadata: _metadata,
      ...rest
    } = this.base;
    return captureStoredDocumentResult(
      { ...rest, documentPlan: this.plan, sections: this.base.metadata.sections },
      { semanticContributions: contributions, documentPlanReference },
    );
  }
  async captureInsertion(result, entries) {
    const produced = result.semanticDocument?.parts,
      proof = readProseInsertion(this.insertion, { source: this.source }),
      rows = proof?.rows;
    if (
      !produced ||
      !rows ||
      result.headings?.length ||
      entries?.length !== rows.length ||
      this.row.value.entry.allocations.length ||
      entries.some(
        (entry) =>
          entry.allocations.length || Object.keys(entry.symbolOutputs).length || (entry.symbolContexts ?? 0),
      ) ||
      (result.symbols && !symbolsMatchUnits(result.symbols, emptyUnitSymbols, this.citations.outputs))
    )
      throw unavailable();
    const first = produced.findIndex((part) => part.kind === "block"),
      last = produced.findLastIndex((part) => part.kind === "block");
    if (first < 0 || produced.some((part) => part.kind === "literal" && part.text.trim()))
      throw unavailable();
    // Match the normal structural splice: retain the old outside separators,
    // and place only the new producers plus their interior literal separators.
    const parts = produced.slice(first, last + 1);
    const blocks = [],
      unitRows = [];
    for (const [partIndex, part] of parts.entries()) {
      if (part.kind === "literal") {
        if (part.text.trim()) throw unavailable();
        continue;
      }
      const index = blocks.length,
        row = rows[index];
      if (
        part.kind !== "block" ||
        !row ||
        canonical(part.sourcePosition) !== canonical(row.position) ||
        canonical(entries[index].block) !== canonical(part)
      )
        throw unavailable();
      blocks.push(part);
      unitRows.push({
        gap: row.gap.length,
        length: row.text.length,
        partIndex: this.row.value.partIndex + partIndex,
        entry: entries[index],
        publicUnit: { ...this.plan.units[index], positioned: true },
        compilation: this.plan.compilationUnits[index],
      });
      delete unitRows.at(-1).publicUnit.start;
      delete unitRows.at(-1).publicUnit.end;
    }
    if (blocks.length !== rows.length) throw unavailable();
    const contributions = await this.contributions.spliceParagraphs(
      this.insertion,
      this.row.value.partIndex,
      parts,
      { signal: this.signal },
    );
    const objects =
      this.planHeader.version === 4 ||
      (this.planHeader.version === 5 && this.planHeader.objects !== undefined)
        ? await openUnitPlanStore(this.store.root, this.planHeader.objects, {
            write: true,
            signal: this.signal,
            headerStore: this.store,
          })
        : this.store;
    const root = await new UnitPlanReader(
      objects,
      this.base.documentPlanReference.root,
      this.planWork,
    ).spliceParagraphs(this.ordinal, unitRows, { partShift: parts.length - 1, signal: this.signal });
    const header = {
        ...this.planHeader,
        baseline: { ...this.planHeader.baseline, generation: this.generation },
      },
      documentPlanReference = {
        version: header.version,
        root,
        header: await this.store.put(canonical(header)),
      };
    this.signal?.throwIfAborted();
    this.environment.assertCurrent();
    this.nextPlan = documentPlanReference;
    this.rangeParts = parts;
    const {
      storageVersion: _storage,
      semanticContributions: _parts,
      documentPlanReference: _plan,
      metadata: _metadata,
      ...rest
    } = this.base;
    return captureStoredDocumentResult(
      { ...rest, documentPlan: this.plan, sections: this.base.metadata.sections },
      { semanticContributions: contributions, documentPlanReference },
    );
  }
  async persist(_request, directory) {
    this.directory = directory;
  }
  async publish() {
    if (!this.directory || !this.nextPlan) return;
    await this.directory.catalogue.publishPlan(
      { root: this.nextPlan.root, generation: this.generation, dependencies: this.dependencies },
      { signal: this.signal, assertCurrent: () => this.environment.assertCurrent() },
    );
  }
  accept() {}
  preparedBlocks(_document, analysisKey, fallback) {
    if (this.insertion) return fallback;
    const candidates = new Map();
    const get = (body, part, partIndex) => {
      const fresh = fallback?.get(body, part, partIndex);
      if (fresh) return fresh;
      const old = candidates.get(partIndex),
        prepared = old?.prepared;
      if (
        part?.kind !== "block" ||
        part.body !== body ||
        !prepared ||
        prepared.key !== analysisKey ||
        prepared.engine !== process.versions.v8 ||
        prepared.reference.analysisKey !== analysisKey ||
        old.block.body !== body ||
        canonical(deliveryContent(old.block)) !== canonical(deliveryContent(part))
      )
        return undefined;
      return prepared.reference;
    };
    return Object.freeze({
      get,
      demand: async (jobs, { signal } = {}) => {
        signal?.throwIfAborted();
        const wanted = jobs.filter(
          ({ part, partIndex }) =>
            part?.kind === "block" &&
            Number.isSafeInteger(partIndex) &&
            partIndex >= 0 &&
            partIndex !== this.row.value.partIndex,
        );
        let rows;
        try {
          rows = await this.planReader.parts(
            wanted.map((job) => job.partIndex),
            signal,
          );
        } catch (error) {
          signal?.throwIfAborted();
          if (["ENOENT", "ENOTDIR", "UNIT_PLAN_INVALID"].includes(error?.code)) return;
          throw error;
        }
        for (const job of wanted) {
          const row = rows.get(job.partIndex),
            value = row?.value,
            prepared = value?.entry?.prepared,
            occurrence = value?.publicUnit?.occurrence;
          const identity =
            typeof occurrence === "string" && occurrence.startsWith(this.document + "#unit-")
              ? occurrence.slice((this.document + "#unit-").length)
              : null;
          const serial = /^b[0-9a-z]+$/u.test(identity ?? "") ? parseInt(identity.slice(1), 36) : NaN;
          const author = this.consumed.get(row?.ordinal);
          if (
            !row ||
            value.partIndex !== job.partIndex ||
            value.groupFrom !== row.ordinal ||
            value.publicUnit?.positioned !== true ||
            !Number.isSafeInteger(serial) ||
            serial >= this.identityLimit ||
            (author && author.identity !== identity) ||
            !prepared ||
            prepared.key !== analysisKey ||
            prepared.engine !== process.versions.v8 ||
            prepared.reference.analysisKey !== analysisKey ||
            canonical(deliveryContent(value.entry.block)) !== canonical(deliveryContent(job.part))
          )
            continue;
          // This is a content preparation hint, not a native syntax/page witness.
          // The actual page reader still authenticates envelope and all resources.
          candidates.set(job.partIndex, { block: value.entry.block, prepared });
        }
      },
    });
  }
}

/** Eligibility is intentionally smaller than native incremental parsing. A
 * miss/failure returns to the existing complete producer, including repair. */
export async function compileStoredParagraph({
  source,
  data,
  session,
  syntaxPersistence,
  makeOptions,
  compileDocument,
  onWork,
}) {
  const { task, cacheRoot, syntaxKey, force, signal } = data,
    document = task.documentPath,
    prior = task.previousCommandInputs;
  let options;
  if (
    force ||
    data.allowStoredParagraph === false ||
    task.pipeline !== "document" ||
    !task.qualityAlgorithm ||
    task.commentReview === "preview" ||
    !hash(task.syntaxBaseDigest) ||
    task.syntaxBaseDigest === task.hash ||
    !hash(task.previousDocumentArtifact) ||
    !prior ||
    typeof document !== "string" ||
    source.length > 20 * 2 ** 20 ||
    /example-asset=|(?:`{3,}|~{3,})[ \t]*inline-app(?:\s|$)/mu.test(source)
  )
    return null;
  const identity = path.posix.relative("/__docs__", document);
  if (!identity.startsWith("docs/") || identity.split("/").some((part) => part === "..")) return null;
  const started = performance.now(),
    work = syntaxStoreWork(),
    planWork = unitPlanWork(),
    contributionWork = {};
  let store;
  const witnessWork = {},
    persistedSyntaxWork = {};
  try {
    let witness;
    await unchangedAuthoredCodeForParagraph(
      source,
      { inputDigest: task.syntaxBaseDigest, documentIdentity: identity, syntaxDocument: document },
      {
        cacheRoot,
        syntaxKey,
        commandInputs: prior,
        signal: signal,
        retainBaseline: true,
        onSourceWitness: (value) => {
          witness = value;
        },
        onWork: (counts) => Object.assign(witnessWork, counts),
      },
    );
    const expected = {
      previousDigest: task.syntaxBaseDigest,
      currentDigest: task.hash,
      documentIdentity: identity,
      syntaxKey,
    };
    const baseline = sourceParagraphBaseline(witness, expected);
    if (!baseline) return null;
    const { before, reference, change } = baseline;
    const insertion = sourceParagraphInsertion(witness, expected);
    store = await openSyntaxObjectStore(cacheRoot, document, syntaxKey, { signal: signal });
    if (!store) return null;
    const syntax = await openStoredSyntax(store, reference, {
      document,
      implementation: syntaxKey,
      sourceDigest: task.syntaxBaseDigest,
      signal: signal,
      work,
    });
    const selected = await syntax.containing(change.start);
    if (!selected || selected.kind !== "paragraph") return null;
    const inserted = insertion && readProseInsertion(insertion, { before, source, root: syntax.header.root });
    if (insertion && !inserted) return null;
    const delta = source.length - before.length,
      position = inserted
        ? inserted.rows.at(-1).position
        : {
            start: selected.position.start,
            end: {
              ...selected.position.end,
              offset: selected.position.end.offset + delta,
              column: selected.position.end.column + delta,
            },
          };
    const nextId = syntax.header.syntax.identityMeta.nextId,
      identities = new Map(),
      ordinals = new Map();
    const register = (row) => {
      const serial = /^b[0-9a-z]+$/u.test(row.identity) ? parseInt(row.identity.slice(1), 36) : NaN;
      if (
        !Number.isSafeInteger(serial) ||
        serial >= nextId ||
        !Number.isSafeInteger(row.ordinal) ||
        row.ordinal < 0 ||
        row.ordinal >= syntax.count ||
        (identities.has(row.identity) && identities.get(row.identity) !== row.ordinal) ||
        (ordinals.has(row.ordinal) && ordinals.get(row.ordinal) !== row.identity)
      )
        throw unavailable();
      identities.set(row.identity, row.ordinal);
      ordinals.set(row.ordinal, row.identity);
    };
    register(selected);
    const imageRows = await syntax.matching(["image", "imageReference", "definition", "code"]);
    for (const row of imageRows) {
      register(row);
      if (before.slice(row.position.start.offset, row.position.end.offset) !== row.text) throw unavailable();
    }
    const imageTree = { type: "root", children: imageRows.map((row) => row.node) };
    const assetBytes = task.assetBytes ?? captureLocalImageInputs(imageTree, task.sourcePath).assetBytes;
    options = makeOptions({ ...task, assetBytes });
    const regions = options.blockRegions;
    if (
      !regions?.semanticIR ||
      !regions.unitDirectoryKey ||
      regions.force ||
      regions.developmentDraft ||
      regions.invalidatedBodies?.length ||
      options.onWebTree ||
      options.onDomainRecords ||
      options.reviewManifest
    )
      throw unavailable();
    const audit = options.sourceExcerptAudit;
    if (
      !audit ||
      audit.version !== 1 ||
      audit.inputDigest !== task.hash ||
      !Array.isArray(audit.proofs) ||
      !Array.isArray(audit.sourceCommentFailures) ||
      audit.sourceCommentFailures.length ||
      !Array.isArray(audit.sourceProofUnverified) ||
      audit.sourceProofUnverified.length ||
      (options.sourceDiagnostics ?? []).length
    )
      throw unavailable();
    const proofKey = audit.verification?.proofKey;
    if (
      !hash(proofKey) ||
      !hash(audit.verification?.algorithm) ||
      typeof task.symbols?.cache !== "string" ||
      !task.sourceMetadataReference
    )
      throw unavailable();
    let proof;
    try {
      proof = await readSourceProofProjection(
        path.join(await realpath(task.symbols.cache), "source-verification-proofs", proofKey + ".json"),
        proofKey,
      );
    } catch {
      signal?.throwIfAborted();
      throw unavailable();
    }
    if (
      proof.excerptAudit?.version !== 1 ||
      proof.excerptAudit.inputDigest !== audit.inputDigest ||
      !Array.isArray(proof.excerptAudit.proofs) ||
      !Array.isArray(proof.excerptAudit.sourceCommentFailures) ||
      !Array.isArray(proof.excerptAudit.sourceProofUnverified) ||
      canonical(proof.metadataReference) !== canonical(task.sourceMetadataReference) ||
      proof.hash !== task.sourceMetadataReference.sourceHash ||
      canonical(sourceExcerptFacts(proof.excerptAudit)) !== canonical(sourceExcerptFacts(audit)) ||
      !Array.isArray(proof.diagnostics) ||
      proof.diagnostics.length ||
      proof.sourceVerificationInput?.version !== 1 ||
      !hash(proof.sourceVerificationInput.content) ||
      !Array.isArray(proof.sourceVerificationInput.positions) ||
      proof.sourceVerificationInput.positions.length !== 2
    )
      throw unavailable();
    const sourcePlan = restoreClosedSourceContextProjection(
      source,
      proof.sourceVerificationInput.positions[0],
      proof.sourceContextBindings,
      { parse: parseMarkdownSyntax, unavailable },
    );
    if (!sourcePlan) throw unavailable();
    const lines = [...new Set(audit.proofs.map((row) => row?.[0]))].sort((a, b) => a - b),
      wanted = [];
    if (lines.some((line) => !Number.isSafeInteger(line) || line < 1)) throw unavailable();
    const breaks = /\r\n?|\n/gu;
    let line = 1,
      offset = 0;
    for (const target of lines) {
      while (line < target) {
        const next = breaks.exec(source);
        if (!next) throw unavailable();
        offset = breaks.lastIndex;
        line++;
      }
      wanted.push(offset >= position.end.offset ? offset - delta : offset);
    }
    const metadata = await syntax.metadataAtOffsets(wanted),
      htmlRows = await syntax.matching(["html"]);
    const consumed = new Map([[selected.ordinal, selected]]);
    for (const row of [...metadata.values(), ...htmlRows]) {
      register(row);
      consumed.set(row.ordinal, row);
    }
    for (const row of metadata.values()) if (!["code", "heading"].includes(row.kind)) throw unavailable();
    for (const row of htmlRows)
      if (before.slice(row.position.start.offset, row.position.end.offset) !== row.text) throw unavailable();
    const htmlTree = { type: "root", children: htmlRows.map((row) => row.node) };
    lowerReaderMetadata(htmlTree);
    let html = false;
    visitSyntaxNodes(htmlTree, "html", () => {
      html = true;
    });
    if (html) throw unavailable();
    const indexRows = [...consumed.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((row) => {
        if (inserted) {
          const shifted = row.ordinal >= selected.ordinal,
            move = (point) => ({
              ...point,
              offset: point.offset + (shifted ? delta : 0),
              line: point.line + (shifted ? inserted.deltaLines : 0),
            });
          return {
            identity: row.identity,
            ordinal: row.ordinal + (shifted ? inserted.inserted : 0),
            block: {
              kind: row.kind,
              position: { start: move(row.position.start), end: move(row.position.end) },
            },
          };
        }
        return {
          identity: row.identity,
          ordinal: row.ordinal,
          block: {
            kind: row.kind,
            position: {
              start: {
                ...row.position.start,
                offset: row.position.start.offset + (row.ordinal > selected.ordinal ? delta : 0),
              },
              end: {
                ...row.position.end,
                offset: row.position.end.offset + (row.ordinal >= selected.ordinal ? delta : 0),
                ...(row.ordinal === selected.ordinal ? { column: row.position.end.column + delta } : {}),
              },
            },
          },
        };
      });
    const indexByOrdinal = new Map(indexRows.map((row) => [row.ordinal, row]));
    const index = {
      count: syntax.count + (inserted?.inserted ?? 0),
      at: (ordinal) => indexByOrdinal.get(ordinal),
      containing: (offset) => {
        let from = 0,
          to = indexRows.length;
        while (from < to) {
          const middle = (from + to) >>> 1;
          if (indexRows[middle].block.position.end.offset < offset) from = middle + 1;
          else to = middle;
        }
        const row = indexRows[from],
          range = row?.block.position;
        if (
          !Number.isSafeInteger(offset) ||
          !range ||
          offset < range.start.offset ||
          offset > range.end.offset ||
          !["code", "heading"].includes(row.block.kind)
        )
          throw unavailable();
        return row;
      },
    };
    const captured = captureDocumentInlineAppInputs(
      source,
      captureCompileOptions({
        ...options,
        reviewVersion: false,
        ...(options.symbols ? { symbols: { ...options.symbols, unverified: [] } } : {}),
      }),
    );
    const request = await prepareCompileRequest(source, captured);
    const dependencies = documentUnitDependencies({ source }, index, request.environment, request.options);
    const base = await readDocumentArtifact(session.store, task.previousDocumentArtifact, {
      sourceDigest: task.syntaxBaseDigest,
      commentReview: task.commentReview,
      references: false,
      signal: signal,
    });
    if (
      base.storageVersion !== 4 ||
      !fields(base, [
        "version",
        "storageVersion",
        "semanticContributions",
        "documentPlanReference",
        "headings",
        "metadata",
        "symbols",
        "inlineAppPayloads",
        "mediaPayloads",
      ]) ||
      !fields(base.metadata, [
        "title",
        "sections",
        "sourceManifest",
        "inputDigest",
        "qualityInput",
        "sourceStatus",
        "imageDependencies",
        "compilerDialects",
      ]) ||
      !fields(base.semanticContributions, [
        "version",
        "partsRoot",
        "positionsRoot",
        "count",
        "metadata",
        "objects",
      ]) ||
      !fields(base.semanticContributions.metadata, ["version"]) ||
      !Array.isArray(base.metadata.sections) ||
      !Array.isArray(base.metadata.imageDependencies) ||
      base.metadata.imageDependencies.some((value) => typeof value !== "string")
    )
      throw unavailable();
    const plan = await openDocumentPlanReference(session.store, base.documentPlanReference, {
      signal: signal,
      work: planWork,
    });
    if (
      !fields(plan.header, [
        "version",
        "planVersion",
        "document",
        "title",
        "sections",
        "sectionsRoot",
        "objects",
        "baseline",
      ]) ||
      !fields(plan.header.baseline, ["generation", "dependencies", "citationOutputs"]) ||
      plan.header.document !== document ||
      plan.header.baseline?.generation !== task.syntaxBaseDigest ||
      plan.header.baseline.dependencies !== dependencies ||
      plan.count !== syntax.count
    )
      throw unavailable();
    const selectedRows = await plan.range(selected.ordinal, selected.ordinal + 1),
      selectedPlan = selectedRows.rows[0];
    if (
      selectedRows.rows.length !== 1 ||
      selectedPlan.ordinal !== selected.ordinal ||
      selectedPlan.value.syntaxKind !== selected.kind ||
      selectedPlan.value.publicUnit?.occurrence !== document + "#unit-" + selected.identity ||
      selectedPlan.offset + selectedPlan.node.gap !== selected.position.start.offset ||
      selectedPlan.offset + selectedPlan.node.gap + selectedPlan.node.length !== selected.position.end.offset
    )
      throw unavailable();
    const old = selectedPlan?.value;
    if (
      !old?.entry ||
      !fields(selectedPlan.node, [
        "version",
        "kind",
        "count",
        "span",
        "height",
        "partSpan",
        "partCount",
        "state",
        "gap",
        "length",
        "publicUnit",
        "compilation",
        "entry",
      ]) ||
      !fields(selectedPlan.node.state, [
        "syntaxKind",
        "lang",
        "kind",
        "groupId",
        "groupStart",
        "groupEnd",
        "partGap",
        "hasPart",
        "allocations",
        "input",
        "producer",
        "symbolContexts",
      ]) ||
      !fields(old.publicUnit, ["kind", "occurrence", "positioned", "section"]) ||
      !fields(old.compilation, ["id", "kind", "occurrences"]) ||
      !fields(old.entry, [
        "key",
        "context",
        "allocations",
        "block",
        "symbolOutputs",
        "symbolContexts",
        "prepared",
      ]) ||
      !fields(old.entry.block, [
        "version",
        "kind",
        "input",
        "body",
        "palette",
        "sourcePosition",
        "utf8Bytes",
        "utf16Length",
      ]) ||
      old.syntaxKind !== "paragraph" ||
      old.lang !== undefined ||
      old.kind !== "block" ||
      old.groupFrom !== selected.ordinal ||
      old.groupTo !== selected.ordinal + 1 ||
      !Number.isSafeInteger(old.partIndex) ||
      old.input !== old.entry.block.input ||
      old.producer !== undefined ||
      (old.entry.symbolContexts ?? 0) !== 0 ||
      Object.keys(old.entry.symbolOutputs).length ||
      (!options.symbols &&
        (base.symbols !== undefined || Object.keys(plan.header.baseline.citationOutputs).length))
    )
      throw unavailable();
    // The context codec hashes JSON insertion order. The complete document CAS
    // canonicalizes citation-map keys, so retain the authenticated producer's
    // original order only after proving the same complete citation facts.
    const contextBytes = await session.store.get(old.entry.context);
    if (!contextBytes) throw unavailable();
    let context;
    try {
      context = JSON.parse(contextBytes);
    } catch {
      throw unavailable();
    }
    if (
      !fields(context, ["version", "symbols", "citations"]) ||
      context.version !== 1 ||
      !context.citations ||
      typeof context.citations !== "object" ||
      Array.isArray(context.citations) ||
      canonical(context.citations) !== canonical(base.symbols?.citationMap ?? {})
    )
      throw unavailable();
    const contributions = await openContributions(
      session.store,
      base.semanticContributions,
      contributionWork,
      { signal: signal },
    );
    const [part] = await contributions.range(old.partIndex, old.partIndex + 1, { signal: signal });
    if (
      part?.part.kind !== "block" ||
      canonical({ ...part.part, sourcePosition: null }) !==
        canonical({ ...old.entry.block, sourcePosition: null })
    )
      throw unavailable();
    if (inserted && old.entry.allocations.length) throw unavailable();
    const unit = { ...old.publicUnit, start: position.start.offset, end: position.end.offset };
    delete unit.positioned;
    const units = inserted
        ? inserted.rows.map((row) => ({
            ...unit,
            occurrence: document + "#unit-" + row.identity,
            start: row.position.start.offset,
            end: row.position.end.offset,
          }))
        : [unit],
      groups = inserted
        ? compilationGroups(
            units,
            inserted.rows.map((row) => row.node),
          )
        : [old.compilation];
    // The fragment has only the retained unit's section membership. The
    // complete outline and its section directory stay with the baseline.
    const sectionIndex =
      unit.section === null ? -1 : base.metadata.sections.findIndex((row) => row?.[0] === unit.section);
    if (unit.section !== null && sectionIndex < 0) throw unavailable();
    const sections =
      sectionIndex < 0 ? [] : await plan.readSections({ from: sectionIndex, to: sectionIndex + 1, signal });
    if (sectionIndex >= 0 && canonical(sections[0]) !== canonical(base.metadata.sections[sectionIndex]))
      throw unavailable();
    const scopePlan = captureDocumentPlan({
      version: plan.header.planVersion,
      document,
      title: plan.header.title,
      sections,
      units,
      compilationUnits: groups,
    });
    const counts = new Map();
    for (const allocation of old.entry.allocations)
      if (!counts.has(allocation.namespace)) counts.set(allocation.namespace, allocation.sequence - 1);
    const syntaxInput = inserted
        ? createProseInsertionDocumentSyntax(source, insertion)
        : createParagraphDocumentSyntax(source, position),
      scope = captureUnitCompileScope({
        from: selected.ordinal,
        to: selected.ordinal + units.length,
        definitions: [],
        plan: scopePlan,
        counts,
        syntaxInput,
      });
    store.close();
    store = null;
    const state = new StoredParagraphTrial({
      source,
      document,
      generation: task.hash,
      dependencies,
      position,
      delta,
      insertion,
      ordinal: selected.ordinal,
      identity: selected.identity,
      row: selectedPlan,
      base,
      plan: scopePlan,
      planHeader: plan.header,
      planWork,
      contributions,
      sourcePlan,
      index,
      scope,
      planReader: plan.reader,
      consumed,
      identityLimit: nextId,
      store: session.store,
      signal: signal,
      environment: request.environment,
      citations: {
        citationMap: context.citations,
        outputs: plan.header.baseline.citationOutputs,
        elapsedMs: 0,
      },
    });
    const documentResult = await compileDocument(source, {
      ...options,
      syntaxInput,
      sourcePlan,
      documentUnitState: state,
    });
    // This path admitted only closed prose changes. Its untouched fenced
    // syntax keeps the complete dialect inventory of the accepted source.
    if (Array.isArray(base.metadata.compilerDialects))
      documentResult.metadata.compilerDialects = base.metadata.compilerDialects;
    const syntaxOptions = {
        sourceDigest: task.hash,
        ordinal: selected.ordinal,
        signal: signal,
        assertCurrent: () => request.environment.assertCurrent(),
        onWork: (counts) => Object.assign(persistedSyntaxWork, counts),
      },
      syntaxReference = insertion
        ? await syntaxPersistence.persistInsertion(document, insertion, syntaxOptions)
        : await syntaxPersistence.persistParagraph(document, before, source, syntaxOptions);
    if (!syntaxReference) throw unavailable();
    request.environment.assertCurrent();
    const after =
      inserted &&
      state.rangeParts.map((part) => {
        const occurrence =
          part.kind === "block"
            ? inserted.rows.find((row) => row.position.start.offset === part.sourcePosition.start.offset)
                ?.identity
            : undefined;
        if (part.kind === "block" && !occurrence) throw unavailable();
        return Object.freeze({ part, ...(occurrence ? { occurrence: occurrence + ":0" } : {}) });
      });
    captureStoredParagraphPageEdit(state, document, {
      oldSourceDigest: task.syntaxBaseDigest,
      newSourceDigest: task.hash,
      oldSourceManifest: Object.freeze({ ...base.metadata.sourceManifest }),
      oldDocumentArtifact: task.previousDocumentArtifact,
      ...(inserted
        ? {
            kind: "range",
            from: old.partIndex,
            before: Object.freeze([part.part]),
            after: Object.freeze(after),
          }
        : { ordinal: old.partIndex, oldPart: part.part, newPart: state.pagePart }),
    });
    const syntaxWork = Object.fromEntries(
      Object.keys(work).map((name) => [name, work[name] + (persistedSyntaxWork[name] ?? 0)]),
    );
    onWork?.({
      frontendStoredParagraphReused: 1,
      ...(inserted ? { frontendStoredRangeInsertedUnits: inserted.inserted } : {}),
      frontendStoredParagraphMs: performance.now() - started,
      frontendStoredParagraphSourceBytesRead: witnessWork.authoredParagraphSourceBytesRead ?? 0,
      frontendStoredParagraphWitnessBytesRead: witnessWork.authoredParagraphSyntaxBytesRead ?? 0,
      ...syntaxWork,
      ...planWork,
      ...contributionWork,
    });
    return { document: documentResult, state, syntaxReference };
  } catch (error) {
    signal?.throwIfAborted();
    if (!recoverable(error)) throw error;
    onWork?.({ frontendStoredParagraphFallback: 1 });
    return null;
  } finally {
    store?.close();
  }
}
