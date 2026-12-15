/** Exact inputs observed by source verification, separate from unrelated prose.
 * Uses the verifier's CommonMark extractor, not the renderer's GFM grammar. */
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { implicitSourceUnits } from "../bindings/source-implicit.mjs";
import { sourceMarkdownAst } from "../../authoring/maintenance/source-markdown-ast.mjs";
import { isSourceContextBindingFacts } from "../bindings/source-context-binding-facts.mjs";

const fields = (value, names) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((name) => names.includes(name));
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const line = (value) => Number.isSafeInteger(value) && value > 0;
const text = (node) =>
  node ? { value: node.value, language: node.lang ?? null, meta: node.meta ?? null } : null;
const position = (node) =>
  node
    ? [node.position.start.line, node.position.start.column, node.position.end.line, node.position.end.column]
    : null;

export function sourceVerificationInput(markdown) {
  const tree = sourceMarkdownAst(markdown),
    units = implicitSourceUnits(markdown, tree),
    codes = [],
    parents = [];
  const collect = (node) => {
    if (node.type === "code") codes.push({ node, parents: parents.slice() });
    parents.push(node.type);
    for (const child of node.children ?? []) collect(child);
    parents.pop();
  };
  collect(tree);
  return {
    version: 1,
    content: keyOf("source-verification-input/1", {
      units: units.map(({ node, excerpt }) => [text(node), text(excerpt)]),
      // Preserve every code block, including inline source directives outside
      // Contexts, together with its container types and document order.
      codes: codes.map(({ node, parents }) => [parents, text(node)]),
    }),
    // Byte offsets are not returned source facts. Plain prose can change their
    // values without changing any source binding or diagnostic coordinate.
    positions: [
      units.map(({ node, excerpt }) => [position(node), position(excerpt)]),
      codes.map(({ node }) => position(node)),
    ],
  };
}

/** The coordinator separately proves the current algorithm, metadata, binding
 * and observed source epochs. Unknown result/position contracts keep the full
 * verifier; this first version does not relocate Markdown lines or columns. */
export function reusableSourceVerificationInput(previous, current) {
  if (
    !fields(previous, [
      "metadataReference",
      "hash",
      "file",
      "diagnostics",
      "excerptAudit",
      "contextTargets",
      "contextTargetsKey",
      "sourceVerificationInput",
      "sourceContextBindings",
      "documentComments",
    ]) ||
    !previous.metadataReference ||
    !hex(previous.hash) ||
    !Array.isArray(previous.diagnostics) ||
    previous.diagnostics.length ||
    (previous.sourceContextBindings !== undefined &&
      !isSourceContextBindingFacts(previous.sourceContextBindings))
  )
    return false;
  // These rows depend on the complete excerpt text/lang/meta and resolved
  // source range, already bound by this input and the coordinator's current
  // metadata/binding/project epochs. Unrelated prose is not a comment input.
  if (
    previous.documentComments !== undefined &&
    (!Array.isArray(previous.documentComments) ||
      !previous.documentComments.every(
        (file) =>
          fields(file, ["project", "file", "rows"]) &&
          typeof file.project === "string" &&
          typeof file.file === "string" &&
          Array.isArray(file.rows) &&
          file.rows.every(
            (row) =>
              fields(row, ["offset", "text"]) &&
              Number.isSafeInteger(row.offset) &&
              row.offset >= 0 &&
              typeof row.text === "string",
          ),
      ))
  )
    return false;
  const reference = previous.metadataReference;
  if (
    !fields(reference, ["version", "kind", "sourceHash", "body"]) ||
    reference.version !== 1 ||
    reference.kind !== "source-metadata" ||
    reference.sourceHash !== previous.hash ||
    !fields(reference.body, ["hash", "bytes", "plainBytes"]) ||
    !hex(reference.body.hash) ||
    !line(reference.body.bytes) ||
    !line(reference.body.plainBytes) ||
    !hex(previous.contextTargetsKey) ||
    !Array.isArray(previous.contextTargets) ||
    !previous.contextTargets.every(
      (target) =>
        fields(target, ["source", "lines"]) &&
        typeof target.source === "string" &&
        typeof target.lines === "string",
    )
  )
    return false;
  const input = previous.sourceVerificationInput;
  if (
    !fields(input, ["version", "content", "positions"]) ||
    input.version !== 1 ||
    !hex(input.content) ||
    input.content !== current.content ||
    !Array.isArray(input.positions) ||
    canonical(input.positions) !== canonical(current.positions)
  )
    return false;
  const audit = previous.excerptAudit;
  if (
    !fields(audit, [
      "version",
      "inputDigest",
      "proofs",
      "sourceCommentFailures",
      "sourceProofUnverified",
      "key",
      "verification",
    ]) ||
    audit.version !== 1 ||
    !hex(audit.inputDigest) ||
    !Array.isArray(audit.proofs) ||
    !Array.isArray(audit.sourceCommentFailures) ||
    audit.sourceCommentFailures.length ||
    !Array.isArray(audit.sourceProofUnverified)
  )
    return false;
  if (audit.verification !== undefined && !fields(audit.verification, ["algorithm", "proofKey"]))
    return false;
  const proofFields = [
    "reason",
    "nativeCommentsPreserved",
    "codeIdentityPreserved",
    "project",
    "revision",
    "configurationDigest",
    "file",
    "variant",
    "provenanceKind",
    "snapshot",
    "treeDigest",
    "source",
    "range",
    "sourceHash",
  ];
  if (
    !audit.proofs.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 2 &&
        line(row[0]) &&
        fields(row[1], proofFields) &&
        Object.values(row[1]).every(
          (value) => value === null || typeof value === "string" || typeof value === "boolean",
        ),
    )
  )
    return false;
  return audit.sourceProofUnverified.every(
    (item) =>
      fields(item, ["source", "range", "markdownLine", "reason", "detail"]) &&
      line(item.markdownLine) &&
      Object.entries(item).every(([name, value]) => name === "markdownLine" || typeof value === "string"),
  );
}
