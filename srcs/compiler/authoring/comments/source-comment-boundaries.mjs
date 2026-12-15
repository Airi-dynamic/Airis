/** Plan source-backed native headers and Go declaration-comment boundaries.
 * This does not write files or approve explanatory prose. Callers must validate
 * and commit Markdown and generated source locks as one change set. */
import { implicitSourceUnits, internalizeSourceBindings } from "../../source/bindings/source-implicit.mjs";
import { expandSourceMetadata, sourceRanges } from "../../source/metadata/source-metadata.mjs";
import { frozenRangeResolution } from "../../source/metadata/source-metadata-storage.mjs";
import {
  annotationSourceIdentity,
  nativeDeclarationComments,
  nativeCommentSuffix,
  sourceCommentIntegrity,
} from "../../../scripts/authoring/comments/code-annotation-model.mjs";
import { commentSyntax } from "../../../scripts/authoring/comments/code-comment-syntax.mjs";
import { retainedNativePrefixBounds } from "../../source/bindings/source-native-prefix.mjs";

const identity = (text) => JSON.stringify(annotationSourceIdentity({ text, language: "go" }));

/** A prior text repair may already be correct while generated ranges still
 * include the neighbouring declaration's documentation. Reconcile only when
 * every excerpt in this frozen-file group has exact code and native-comment
 * preservation under the proposed bounds; no Markdown is changed. */
function existingNativeBoundaryCorrections(group) {
  const corrected = new Map();
  for (const unit of group.units) {
    let first = unit.first,
      last = unit.last;
    for (const comment of group.comments) {
      if (
        comment.first >= first &&
        comment.last <= last &&
        comment.declarationLine > last &&
        !nativeCommentSuffix(unit.unit.excerpt.value, group.sourceRows, comment)
      )
        last = Math.min(last, comment.first - 1);
      if (comment.declarationLine === unit.first && comment.first < first) first = comment.first;
    }
    corrected.set(unit, { first, last });
  }
  if (![...corrected].some(([u, b]) => u.first !== b.first || u.last !== b.last)) return null;
  for (const [unit, bounds] of corrected) {
    if (bounds.first > bounds.last) return null;
    const original = group.sourceRows.slice(bounds.first - 1, bounds.last).join("\n");
    const checked = sourceCommentIntegrity({
      original,
      text: unit.unit.excerpt.value,
      language: "go",
      meta: unit.unit.excerpt.meta,
    });
    if (!checked.comparable || !checked.preserved) return null;
  }
  return corrected;
}

export async function planNativeCommentBoundaries(markdown, metadata, readSource) {
  const authored = implicitSourceUnits(markdown),
    bound = implicitSourceUnits(internalizeSourceBindings(markdown, metadata)),
    expanded = implicitSourceUnits(expandSourceMetadata(markdown, metadata).markdown),
    groups = new Map(),
    unresolved = [],
    changes = [],
    edits = [],
    nextMetadata = structuredClone(metadata);
  for (let ordinal = 0; ordinal < authored.length; ordinal++) {
    const unit = authored[ordinal],
      resolved = expanded[ordinal],
      id = bound[ordinal]?.source?.replace(/^ref:/u, "");
    if (!unit.excerpt || !commentSyntax(unit.excerpt.lang)) continue;
    const entry = metadata.references?.[id];
    if (!entry || entry.targets.length !== 1 || !resolved.lines) continue;
    const ranges = sourceRanges(resolved.lines);
    if (ranges.length !== 1) continue;
    const frozen = await readSource({ source: resolved.source, lines: resolved.lines }),
      [first, last] = ranges[0];
    const prefix = retainedNativePrefixBounds({
      source: frozen.text,
      text: unit.excerpt.value,
      language: unit.excerpt.lang,
      meta: unit.excerpt.meta,
      first,
      last,
    });
    if (prefix) {
      const target = nextMetadata.references[id].targets[0];
      target.lines = "L" + prefix.first + "-L" + prefix.last;
      target.resolution = frozenRangeResolution(frozen, [[prefix.first, prefix.last]]);
      changes.push({
        id,
        source: resolved.source,
        markdownLine: unit.excerpt.position.start.line,
        before: resolved.lines,
        after: target.lines,
        transfers: [],
        metadataOnly: true,
        basis: "verbatim-adjacent-native-prefix",
        codeIdentityPreserved: true,
        nativeCommentsPreserved: true,
        explanationApproval: false,
      });
      continue;
    }
    if (commentSyntax(unit.excerpt.lang)?.canonical !== "go") continue;
    const key = JSON.stringify([
      frozen.identity.project,
      frozen.identity.revision,
      frozen.identity.variant,
      frozen.identity.configurationDigest,
      frozen.identity.file,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = {
        frozen,
        sourceRows: frozen.text.replaceAll("\r\n", "\n").split("\n"),
        units: [],
        comments: nativeDeclarationComments({ text: frozen.text, language: "go" }),
      };
      groups.set(key, group);
    }
    const rows = unit.excerpt.value.replaceAll("\r\n", "\n").split("\n");
    group.units.push({
      id,
      unit,
      resolved,
      first,
      last,
      rows,
      nextFirst: first,
      nextLast: last,
      prefix: [],
      transfers: [],
    });
  }
  for (const group of groups.values()) {
    const existing = existingNativeBoundaryCorrections(group);
    if (existing) {
      for (const [u, bounds] of existing) {
        if (u.first === bounds.first && u.last === bounds.last) continue;
        const target = nextMetadata.references[u.id].targets[0];
        target.lines = "L" + bounds.first + "-L" + bounds.last;
        target.resolution = frozenRangeResolution(group.frozen, [[bounds.first, bounds.last]]);
        changes.push({
          id: u.id,
          source: u.resolved.source,
          markdownLine: u.unit.excerpt.position.start.line,
          before: u.resolved.lines,
          after: target.lines,
          transfers: [],
          metadataOnly: true,
          codeIdentityPreserved: true,
          nativeCommentsPreserved: true,
          explanationApproval: false,
        });
      }
      continue;
    }
    // Verify logical code and native attachment, not a one-to-one physical
    // layout: authored explanations may occupy their own lines.
    const preserved = (u) =>
      (u.preserved ??= sourceCommentIntegrity({
        original: group.sourceRows.slice(u.first - 1, u.last).join("\n"),
        text: u.unit.excerpt.value,
        language: "go",
        meta: u.unit.excerpt.meta,
      }).preserved);
    const terminalComment = (u, comment) =>
      nativeCommentSuffix(u.unit.excerpt.value, group.sourceRows, comment);
    // Older code-only mappings can omit a native suffix already present in
    // the authored excerpt. Only exact adjacent frozen comments qualify.
    const adjacentSuffix = (u, comment) =>
      u.last < comment.first &&
      group.sourceRows.slice(u.last, comment.first - 1).every((row) => !row.trim()) &&
      terminalComment(u, comment) !== null;
    let blocked = false;
    for (const comment of group.comments) {
      const donors = group.units.filter(
        (u) =>
          u.first <= comment.first &&
          comment.declarationLine > u.last &&
          (comment.last <= u.last || adjacentSuffix(u, comment)),
      );
      if (!donors.length) continue;
      const owners = group.units.filter(
        (u) => u.first <= comment.declarationLine && comment.declarationLine <= u.last,
      );
      const problem = (reason) => {
        blocked = true;
        unresolved.push({
          source: donors[0].resolved.source,
          commentLine: comment.first,
          declarationLine: comment.declarationLine,
          reason,
        });
      };
      if (!owners.length) {
        problem("owning-declaration-not-in-document");
        continue;
      }
      if ([...donors, ...owners].some((u) => !preserved(u))) {
        problem("source-or-native-comment-unverified");
        continue;
      }
      if (donors.some((u) => u.last !== comment.last && !adjacentSuffix(u, comment))) {
        problem("comment-is-not-terminal-in-excerpt");
        continue;
      }
      const endings = donors.map((u) => terminalComment(u, comment));
      if (endings.some((ending) => !ending)) {
        problem("authored-native-boundary-unverified");
        continue;
      }
      const texts = endings.map((ending) => ending.text);
      if (new Set(texts).size !== 1) {
        problem("reused-comment-has-distinct-explanations");
        continue;
      }
      const transferred = texts[0].split("\n");
      for (const owner of owners) {
        if (owner.first <= comment.first) {
          problem("owner-already-shows-comment-review-redundant-copy");
          break;
        }
        if (owner.first !== comment.declarationLine) {
          problem("owner-range-start-is-not-declaration");
          break;
        }
        owner.nextFirst = comment.first;
        owner.prefix = transferred;
        owner.transfers.push({
          direction: "in",
          sourceFirst: comment.first,
          sourceLast: comment.last,
          from: donors.map((u) => u.id),
        });
      }
      for (let index = 0; index < donors.length; index++) {
        const donor = donors[index],
          ending = endings[index];
        donor.nextLast = Math.min(donor.last, comment.first - 1);
        donor.retainedRows = [...donor.rows.slice(0, ending.start), ...donor.rows.slice(ending.end)];
        donor.transfers.push({
          direction: "out",
          sourceFirst: comment.first,
          sourceLast: comment.last,
          to: owners.map((u) => u.id),
        });
      }
    }
    if (blocked) continue;
    const proposed = [];
    for (const u of group.units) {
      if (u.nextFirst === u.first && u.nextLast === u.last && !u.retainedRows) continue;
      const body = [...u.prefix, ...(u.retainedRows ?? u.rows)].join("\n");
      const original = group.sourceRows.slice(u.nextFirst - 1, u.nextLast).join("\n");
      if (
        identity(body) !== identity(u.unit.excerpt.value) ||
        !sourceCommentIntegrity({ original, text: body, language: "go", meta: u.unit.excerpt.meta }).preserved
      ) {
        blocked = true;
        unresolved.push({
          line: u.unit.excerpt.position.start.line,
          reason: "proposed-boundary-does-not-preserve-code-and-comments",
        });
        break;
      }
      proposed.push({ u, body });
    }
    if (blocked) continue;
    for (const { u, body } of proposed) {
      const target = nextMetadata.references[u.id].targets[0];
      target.lines = "L" + u.nextFirst + "-L" + u.nextLast;
      target.resolution = frozenRangeResolution(group.frozen, [[u.nextFirst, u.nextLast]]);
      const node = u.unit.excerpt,
        headEnd = markdown.indexOf("\n", node.position.start.offset) + 1,
        tailStart = markdown.lastIndexOf("\n", node.position.end.offset - 1) + 1;
      const newline = markdown.slice(headEnd - 2, headEnd) === "\r\n" ? "\r\n" : "\n";
      edits.push({ at: headEnd, end: tailStart, text: body.replaceAll("\n", newline) + newline });
      changes.push({
        id: u.id,
        source: u.resolved.source,
        markdownLine: node.position.start.line,
        before: u.resolved.lines,
        after: target.lines,
        transfers: u.transfers,
        codeIdentityPreserved: true,
        nativeCommentsPreserved: true,
        explanationApproval: false,
      });
    }
  }
  let result = markdown;
  for (const edit of edits.sort((a, b) => b.at - a.at))
    result = result.slice(0, edit.at) + edit.text + result.slice(edit.end);
  return { markdown: result, metadata: nextMetadata, changes, unresolved };
}
