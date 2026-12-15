/** Host-only edit proof for the existing code-only author audit. No syntax,
 * source-verification or renderer recipe imports this storage adapter. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { readImmutableCommandManifest } from "../../command/inputs/command-acquisition-record.mjs";
import { syntaxSessionStore } from "../../document/syntax/syntax-session-store.mjs";
import {
  openSyntaxObjectStore,
  corruptSyntaxStore,
  busySyntaxStore,
} from "../../document/syntax/syntax-object-store.mjs";
import { openStoredSyntax, syntaxStoreWork } from "../../document/syntax/markdown-syntax-store.mjs";
import { isLocallyEditablePlainParagraph } from "../../document/syntax/markdown-syntax.mjs";
import { sourceChangeRange } from "../../authoring/maintenance/source-change-range.mjs";
import { observeProseInsertion, readProseInsertion } from "../../document/syntax/prose-range.mjs";

const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const safe = (value) =>
  typeof value === "string" &&
  !path.isAbsolute(value) &&
  value.split(/[\\/]/u).every((part) => part && part !== "." && part !== "..");
const shape = (value, names) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((name) => names.includes(name));
const sourceWitnesses = new WeakMap();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Only this invocation's authenticated helper can issue a source invariant.
 * Copying/serializing a token cannot recreate its private proof. */
export function matchesSourceParagraphWitness(token, expected) {
  const proof = token && sourceWitnesses.get(token);
  return Boolean(
    proof &&
    ["previousDigest", "currentDigest", "documentIdentity", "syntaxKey"].every(
      (name) => proof[name] === expected?.[name],
    ),
  );
}
export function sourceParagraphInsertion(token, expected) {
  return matchesSourceParagraphWitness(token, expected) ? sourceWitnesses.get(token).insertion : undefined;
}
export function sourceParagraphBaseline(token, expected) {
  return matchesSourceParagraphWitness(token, expected) ? sourceWitnesses.get(token).baseline : undefined;
}
export function relocateSourceParagraphLine(token, value, expected) {
  if (!matchesSourceParagraphWitness(token, expected) || !Number.isSafeInteger(value) || value < 1)
    return undefined;
  const insertion = sourceParagraphInsertion(token, expected);
  if (!insertion) return value;
  const plan = readProseInsertion(insertion),
    position = plan?.row.position;
  if (!position || (value >= position.start.line && value <= position.end.line)) return undefined;
  return value > position.end.line ? value + plan.deltaLines : value;
}
/** Preserve source facts only after this invocation proved a closed plain
 * insertion. Markdown coordinates move with the unchanged author owners. */
export function relocateSourceParagraphProof(token, previous, expected) {
  if (!matchesSourceParagraphWitness(token, expected)) return null;
  const insertion = sourceParagraphInsertion(token, expected);
  if (!insertion) return previous;
  const plan = readProseInsertion(insertion);
  if (!plan) return null;
  const line = (value) => {
    const next = relocateSourceParagraphLine(token, value, expected);
    if (next === undefined) throw Error("source owner overlaps prose insertion");
    return next;
  };
  const range = (value) => (value === null ? null : [line(value[0]), value[1], line(value[2]), value[3]]);
  const record = (value) => ({ ...value, markdownLine: line(value.markdownLine) });
  try {
    const input = previous.sourceVerificationInput,
      audit = previous.excerptAudit;
    return {
      ...previous,
      sourceVerificationInput: {
        ...input,
        positions: [input.positions[0].map((pair) => pair.map(range)), input.positions[1].map(range)],
      },
      excerptAudit: {
        ...audit,
        proofs: audit.proofs.map(([at, fact]) => [line(at), fact]),
        sourceCommentFailures: audit.sourceCommentFailures.map(record),
        sourceProofUnverified: audit.sourceProofUnverified.map(record),
      },
    };
  } catch {
    return null;
  }
}
function separatedParagraph(source, start, end) {
  // Do not split CRLF into two line endings. A real blank line isolates this
  // plain paragraph from GFM-only table/container continuation in CommonMark.
  return (
    (start === 0 || /(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))$/u.test(source.slice(0, start))) &&
    (end === source.length ||
      /^(?:\r\n|\n|\r(?!\n))[ \t]*(?:(?:\r\n|\n|\r(?!\n))|$)/u.test(source.slice(end)))
  );
}

/** A native GFM paragraph containing only the existing plain-text alphabet
 * cannot introduce code, containers, references or line boundaries. Replacing
 * that one paragraph preserves every input and coordinate of checkAuthoredCode.
 * The old audit's current algorithm/key are checked by the owning pool. */
export async function unchangedAuthoredCodeForParagraph(
  markdown,
  previous,
  { cacheRoot, syntaxKey, commandInputs, signal, onWork, onSourceWitness, retainBaseline = false } = {},
) {
  if (
    !hex(previous?.inputDigest) ||
    !safe(previous.documentIdentity) ||
    typeof previous.syntaxDocument !== "string" ||
    !hex(syntaxKey) ||
    !hex(commandInputs?.snapshot) ||
    typeof commandInputs.origin !== "string" ||
    typeof commandInputs.manifest !== "string" ||
    typeof cacheRoot !== "string"
  )
    return false;
  let store;
  const work = syntaxStoreWork();
  try {
    signal?.throwIfAborted();
    const manifest = readImmutableCommandManifest(commandInputs.manifest, {
      root: commandInputs.origin,
      identity: commandInputs.snapshot,
    });
    const entry = manifest.files.find((file) => file.name === previous.documentIdentity);
    if (entry?.hash !== previous.inputDigest || entry.link !== undefined) return false;
    const bytes = await readFile(path.join(path.dirname(commandInputs.manifest), entry.name));
    signal?.throwIfAborted();
    if (digest(bytes) !== previous.inputDigest) return false;
    let before;
    try {
      before = utf8.decode(bytes);
    } catch (error) {
      if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
      return false;
    }
    const change = sourceChangeRange(before, markdown);
    if (change.start === before.length && change.start === markdown.length) return false;
    const reference = await syntaxSessionStore(cacheRoot, syntaxKey).reference(
      previous.syntaxDocument,
      previous.inputDigest,
    );
    if (!reference || reference.sourceBytes !== bytes.length) return false;
    store = await openSyntaxObjectStore(cacheRoot, previous.syntaxDocument, syntaxKey, { signal });
    if (!store) return false;
    const directory = await openStoredSyntax(store, reference, {
      document: previous.syntaxDocument,
      implementation: syntaxKey,
      sourceDigest: previous.inputDigest,
      signal,
      work,
    });
    const native = directory.header.syntax,
      identities = native?.identityMeta;
    if (
      directory.header.sourceUnits !== before.length ||
      native?.root?.type !== "root" ||
      native.position?.end?.offset !== before.length ||
      identities?.version !== 1 ||
      identities.document !== previous.syntaxDocument ||
      !Number.isSafeInteger(identities.nextId) ||
      identities.nextId < 1
    )
      return false;
    const baseline = retainBaseline ? Object.freeze({ before, reference, change }) : undefined;
    const insertion =
      change.start === change.oldEnd &&
      markdown.length > before.length &&
      (await observeProseInsertion(directory, before, markdown));
    if (insertion) {
      if (onSourceWitness) {
        const token = Object.freeze({});
        sourceWitnesses.set(
          token,
          Object.freeze({
            previousDigest: previous.inputDigest,
            currentDigest: digest(markdown),
            documentIdentity: previous.documentIdentity,
            syntaxKey,
            insertion,
            baseline,
          }),
        );
        onSourceWitness(token);
      }
      onWork?.({ authoredParagraphReused: 1, authoredParagraphSourceBytesRead: bytes.length });
      return true;
    }
    const row = await directory.containing(change.start);
    const serial =
      typeof row?.identity === "string" && /^b[0-9a-z]+$/u.test(row.identity)
        ? Number.parseInt(row.identity.slice(1), 36)
        : NaN;
    if (
      !Number.isSafeInteger(serial) ||
      serial >= identities.nextId ||
      row.kind !== "paragraph" ||
      row.node?.type !== "paragraph" ||
      !shape(row.node, ["type", "children", "position"]) ||
      !Array.isArray(row.node.children) ||
      row.node.children.length !== 1 ||
      !shape(row.node.children[0], ["type", "value", "position"]) ||
      row.node.children[0].type !== "text" ||
      row.node.children[0].value !== row.text ||
      row.position.start.column !== 1 ||
      row.node.position?.start?.column !== 1 ||
      row.position.start.offset > change.start ||
      row.position.end.offset < change.oldEnd ||
      row.text !== before.slice(row.position.start.offset, row.position.end.offset) ||
      row.node.position.end.offset - row.node.position.start.offset !== row.text.length ||
      !isLocallyEditablePlainParagraph(row.text)
    )
      return false;
    const replacement = markdown.slice(
      row.position.start.offset,
      row.position.end.offset + markdown.length - before.length,
    );
    if (!isLocallyEditablePlainParagraph(replacement)) return false;
    // No newline can move code or diagnostic line/column coordinates. Offsets
    // after this paragraph may move; author audits never expose those offsets.
    if (onSourceWitness && separatedParagraph(before, row.position.start.offset, row.position.end.offset)) {
      // Both parsers share remark-parse. The strict alphabet contains no
      // CommonMark or GFM extension delimiters; unchanged empty-line boundaries
      // keep this one single-text paragraph independent under either grammar.
      const token = Object.freeze({});
      sourceWitnesses.set(
        token,
        Object.freeze({
          previousDigest: previous.inputDigest,
          currentDigest: digest(markdown),
          documentIdentity: previous.documentIdentity,
          syntaxKey,
          baseline,
        }),
      );
      onSourceWitness(token);
    }
    onWork?.({ authoredParagraphReused: 1, authoredParagraphSourceBytesRead: bytes.length });
    return true;
  } catch (error) {
    if (
      corruptSyntaxStore(error) ||
      busySyntaxStore(error) ||
      ["ENOENT", "ENOTDIR", "INVALID_ACQUISITION_PROOF"].includes(error.code) ||
      error instanceof SyntaxError
    )
      return false;
    throw error;
  } finally {
    store?.close();
    if (store)
      onWork?.({
        authoredParagraphSyntaxNodesRead: work.syntaxDirectoryNodesRead,
        authoredParagraphSyntaxPayloadsRead: work.syntaxPayloadsRead,
        authoredParagraphSyntaxBytesRead:
          work.syntaxDirectoryBytesRead + work.syntaxPayloadBytesRead + work.syntaxLexemeBytesRead,
      });
  }
}
