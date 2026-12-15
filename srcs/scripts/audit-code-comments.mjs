#!/usr/bin/env node
/** Audit all authored fences and all comment changes in both Git diff surfaces. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { projectConfig, projectConfigPath } from "./project-config.mjs";
import { collectionIncluded } from "./config/collection-selection.mjs";
import { scanRenderedMarkdownFences } from "./authoring/comments/rendered-fence-inventory.mjs";
import { ACTIVE_DSL_FENCES } from "../plugins/sections/custom-block-validation.mjs";
import { canonicalLanguage, isSupportedCodeLanguage } from "./authoring/comments/code-language-registry.mjs";
import { analyzeCodeBlock, COMMENT_RULE_VERSION } from "./authoring/comments/code-annotations.mjs";
import { atomicWrite } from "../compiler/storage/store.mjs";
import {
  createCommentAuditInputs,
  createCommentAuditScope,
} from "./authoring/comments/comment-audit-inputs.mjs";
import { auditCommentChanges } from "./authoring/comments/comment-change-audit.mjs";
import {
  createSourceSession,
  readDocumentSources,
  frozenSourceReader,
} from "../compiler/source/metadata/source-metadata-files.mjs";
import { implicitSourceUnits } from "../compiler/source/bindings/source-implicit.mjs";
import { createDocumentSyntax, readDocumentSyntax } from "../compiler/document/syntax/document-syntax.mjs";
import { resolveSourceMetadata } from "../compiler/source/metadata/source-metadata.mjs";
import { verifiedOriginalExcerpts } from "../compiler/authoring/comments/comment-source-proof.mjs";
import { sourceDocuments } from "../compiler/authoring/maintenance/source-maintenance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
let output,
  allAuthored = false,
  collections = [],
  documents = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--output")
    output = path.resolve(process.env.AIRI_DOCS_CALLER_ROOT || process.cwd(), args[++i]);
  else if (args[i] === "--all") allAuthored = true;
  else if (args[i] === "--collection") collections.push(args[++i]);
  else if (args[i] === "--document") {
    const document = path.resolve(root, args[++i]);
    if (!document.startsWith(path.join(root, "docs") + path.sep) || !document.endsWith(".md"))
      throw Error("--document must identify a Markdown file under docs");
    if (!fs.statSync(document).isFile()) throw Error("--document is not a file");
    documents.push(document);
  } else throw Error(`unknown option ${args[i]}`);
}
const auditScope = createCommentAuditScope(root, {
  documents,
  collections,
  includeCollection:
    allAuthored || documents.length
      ? undefined
      : (collection) =>
          collectionIncluded(collection, {
            excluded: projectConfig.collections?.excludeDefault,
            explicit: collections,
          }),
});
const report = {
  version: COMMENT_RULE_VERSION,
  scope: {
    collections,
    allAuthored,
    documents: documents.map((file) => path.relative(root, file)),
    inventory: auditScope.description,
  },
  ok: true,
  blocks: 0,
  checkedLines: 0,
  missingLines: 0,
  placeholderLines: 0,
  summaries: {},
  failures: [],
  exemptions: [],
  sourceProofFailures: [],
  sourceCommentFailures: [],
  sourceProofUnverified: [],
  sourceProofNotApplicable: [],
  sourceProofs: [],
  inputs: {},
  inputChanges: [],
  commentChanges: { staged: [], unstaged: [] },
};
const auditInputs = createCommentAuditInputs(root);
const inputSnapshot = auditInputs.snapshot;
const sitePhrases = path.join(root, "config/authoring-phrases.json");
await inputSnapshot.captureMany([
  projectConfigPath,
  ...(fs.existsSync(sitePhrases) ? [sitePhrases] : []),
  path.join(root, "srcs/scripts/audit-code-comments.mjs"),
  path.join(root, "srcs/scripts/config/collection-selection.mjs"),
  path.join(root, "srcs/scripts/project-config.mjs"),
  path.join(root, "srcs/scripts/authoring/comments/code-annotations.mjs"),
  path.join(root, "srcs/scripts/authoring/comments/code-annotation-model.mjs"),
  path.join(root, "srcs/scripts/authoring/comments/code-annotation-continuation.mjs"),
  path.join(root, "srcs/render/code/excerpt-lines.mjs"),
  path.join(root, "srcs/scripts/authoring/comments/code-comment-placeholders.mjs"),
  path.join(root, "srcs/scripts/authoring/comments/comment-audit-inputs.mjs"),
  path.join(root, "srcs/scripts/authoring/comments/code-comment-syntax.mjs"),
  path.join(root, "srcs/languages/comment-lexer.mjs"),
  path.join(root, "srcs/compiler/authoring/comments/comment-source-proof.mjs"),
  path.join(root, "srcs/compiler/authoring/maintenance/source-maintenance.mjs"),
]);
const sourceSession = await createSourceSession(root, {
  lockText: await inputSnapshot.text(path.join(root, "symbols.lock.json")),
});
// Collections with symbols off and no source repository or history (fixtures,
// review corpora) have no frozen source. Reuse source maintenance's
// classification so the audit and the build agree on which documents are proven.
const unmanagedDocuments = new Set(
  (await sourceDocuments(root, "docs", { publishedOnly: true })).excludedUnmanaged,
);
try {
  for (const filename of auditScope.files) {
    const relative = path.relative(root, filename),
      collection = path.dirname(relative).slice("docs/".length);
    if (collections.length && !collections.includes(collection)) continue;
    const text = await inputSnapshot.text(filename);
    let sourceProofs = new Map();
    const syntaxInput = createDocumentSyntax(text);
    const tree = readDocumentSyntax(syntaxInput, text);
    const sourceUnits = implicitSourceUnits(text, tree);
    const boundLines = new Set(
      sourceUnits
        .filter((unit) => unit.source && unit.excerpt)
        .map((unit) => unit.excerpt.position.start.line),
    );
    if (sourceUnits.some((unit) => unit.excerpt) && unmanagedDocuments.has(filename))
      report.sourceProofNotApplicable.push({
        file: relative,
        reason: "unmanaged-collection",
        excerpts: sourceUnits.filter((unit) => unit.excerpt).length,
      });
    else if (sourceUnits.some((unit) => unit.excerpt)) {
      try {
        const sources = await readDocumentSources(filename, {
          root,
          session: sourceSession,
          markdown: text,
          snapshot: auditInputs.metadataSnapshot,
        });
        const reader = await frozenSourceReader(root, filename, { session: sourceSession });
        sourceProofs = await verifiedOriginalExcerpts(text, {
          sourceMetadata: sources?.metadata,
          sourcePlan: resolveSourceMetadata(text, sources?.metadata, { tree }),
          syntaxInput,
          onUnverified: (item) => report.sourceProofUnverified.push({ file: relative, ...item }),
          readSource: reader,
          onCommentIntegrity: (failures) =>
            report.sourceCommentFailures.push(...failures.map((item) => ({ file: relative, ...item }))),
        });
      } catch (error) {
        report.sourceProofFailures.push({ file: relative, error: error.message });
      }
    }
    const summary = (report.summaries[collection] ??= {
      blocks: 0,
      checkedLines: 0,
      missingLines: 0,
      placeholderLines: 0,
    });
    for (const fence of scanRenderedMarkdownFences(text, tree)) {
      if (
        !fence.lang ||
        ACTIVE_DSL_FENCES.has(fence.lang) ||
        !isSupportedCodeLanguage(fence.lang) ||
        ["diff", "source"].includes(fence.lang)
      )
        continue;
      let result = analyzeCodeBlock({
        text: fence.value,
        language: canonicalLanguage(fence.lang),
        meta: fence.meta,
        markdownLine: fence.line,
        sourceBound: boundLines.has(fence.line),
      });
      const proof = sourceProofs.get(fence.line);
      if (proof)
        report.sourceProofs.push({
          ...proof,
          sourceFile: proof.file ?? proof.source,
          file: relative,
          line: fence.line,
        });
      const placeholders = result.placeholderLines.map(({ markdownLine: line, text }) => ({
        line,
        text: text.trim(),
      }));
      for (const value of [report, summary]) {
        value.blocks++;
        value.checkedLines += result.checkedLines;
        value.missingLines += result.uncovered.length;
        value.placeholderLines += placeholders.length;
      }
      if (result.bypass)
        report.exemptions.push({
          file: relative,
          line: fence.line,
          language: result.language,
          reason: result.bypass,
          status: "excluded",
          semanticReview: "not-assessed",
          ...(proof ? { proof } : {}),
        });
      if (result.errors.length || result.uncovered.length)
        report.failures.push({
          file: relative,
          line: fence.line,
          language: result.language,
          errors: result.errors,
          uncovered: result.uncovered,
          placeholders,
        });
    }
  }
} finally {
  sourceSession.close();
}
// Validate the same input generation after the scan. Reuse the compiler's
// content-aware snapshot rather than treating a mixed concurrent edit as current.
Object.assign(report, await auditInputs.finish());
report.inputChanges.push(...auditScope.validate());
// The fences and proofs above belong to the captured projection. Git review
// candidates belong to the live repositories that own the corresponding paths.
const site = process.env.AIRI_DOCS_SITE_ROOT || root;
const framework = process.env.AIRI_DOCS_CALLER_ROOT || root;
const paths = documents.length
  ? documents.map((file) => path.relative(root, file))
  : collections.map((id) => path.join("docs", id));
report.commentChanges = auditCommentChanges(site, { paths });
if (!paths.length && framework !== site) {
  const code = auditCommentChanges(framework);
  for (const [key, rows] of Object.entries(code)) {
    report.commentChanges[key] = [
      ...rows.map((row) => ({ ...row, repository: "framework" })),
      ...report.commentChanges[key].map((row) => ({ ...row, repository: "site" })),
    ];
  }
}
report.ok =
  report.inputChanges.length === 0 &&
  report.failures.length === 0 &&
  report.sourceProofFailures.length === 0 &&
  report.sourceCommentFailures.length === 0 &&
  report.sourceProofUnverified.length === 0;
if (output) await atomicWrite(output, JSON.stringify(report, null, 2) + "\n");
console.log(
  JSON.stringify(
    {
      version: report.version,
      ok: report.ok,
      blocks: report.blocks,
      checkedLines: report.checkedLines,
      missingLines: report.missingLines,
      placeholderLines: report.placeholderLines,
      exemptions: report.exemptions.length,
      sourceProofFailures: report.sourceProofFailures.length,
      sourceCommentFailures: report.sourceCommentFailures.length,
      sourceProofUnverified: report.sourceProofUnverified.length,
      sourceProofNotApplicable: report.sourceProofNotApplicable.length,
      inputPolicy: report.inputPolicy,
      inputChanges: report.inputChanges,
      inputMetrics: inputSnapshot.counters,
      reportPath: output ?? null,
      summaries: report.summaries,
      commentChanges: Object.fromEntries(
        Object.entries(report.commentChanges).map(([key, rows]) => [
          key,
          { changed: rows.length, knownPlaceholders: rows.filter((row) => row.knownPlaceholder).length },
        ]),
      ),
    },
    null,
    2,
  ),
);
if (!report.ok) process.exitCode = 1;
