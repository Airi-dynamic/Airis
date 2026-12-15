/** Author-facing Contexts name a file only; stable IDs stay in generated metadata. */
import { digest } from "../../storage/cache/native-digest.mjs";
import { syntaxTextOrigin } from "../../document/syntax/markdown-syntax.mjs";
import { isCertifiedImmutable } from "../../kernel/value-runtime.mjs";
import { syntaxMayContain } from "../../document/syntax/syntax-observation.mjs";
import { sourceMarkdownAst } from "../../authoring/maintenance/source-markdown-ast.mjs";
import { annotationSourceIdentity } from "../../../scripts/authoring/comments/code-annotation-model.mjs";
import { mapExcerptLines, prepareSourceLines } from "./source-excerpt-mapping.mjs";
import { candidateSafetyProjection } from "../verification/source-safety-candidate.mjs";

// Analysis belongs to immutable syntax content, not an author occurrence or a
// successful provenance verdict. Native syntax sessions retain these keys;
// ordinary callers share only within their current unchanged node.
const contextFacts = new WeakMap(),
  excerptFacts = new WeakMap();
const bindingIndexes = new WeakMap(),
  proofMatches = new WeakMap();
function textFact(cache, node, compute, work) {
  const key = syntaxTextOrigin(node) ?? node;
  const previous = cache.get(key);
  if (
    previous &&
    previous.value === node.value &&
    previous.language === node.lang &&
    previous.meta === node.meta
  ) {
    work.sourceIdentityAnalysesReused++;
    return previous.result;
  }
  work.sourceIdentityAnalysesComputed++;
  const result = Object.freeze(compute());
  cache.set(key, {
    value: node.value,
    language: node.lang,
    meta: node.meta,
    result,
  });
  return result;
}
const special = new Set(["context", "section", "tree", "directory", "mermaid"]);
// Shared sibling-boundary traversal. A lexical author check needs only the
// current source-bound excerpt lines, not source anchor/code identity facts.
function* implicitSourcePairs(nodes) {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type !== "code" || node.lang !== "context") {
      if (syntaxMayContain(node, ["code"]) && node.children) yield* implicitSourcePairs(node.children);
      continue;
    }
    let excerpt = null;
    for (let j = i + 1; j < nodes.length; j++) {
      const next = nodes[j];
      if (next.type === "heading" || (next.type === "code" && special.has(next.lang))) break;
      if (next.type === "code") {
        excerpt = next;
        break;
      }
    }
    yield { node, excerpt };
  }
}
/** Lexical sourceBound classification only; this grants no frozen provenance. */
export function sourceBoundExcerptLines(tree) {
  const lines = new Set();
  for (const { node, excerpt } of implicitSourcePairs(tree.children))
    if (excerpt && /^source:\s*(.+)$/mu.exec(node.value)?.[1]) lines.add(excerpt.position.start.line);
  return lines;
}
export function implicitSourceUnits(markdown, tree = sourceMarkdownAst(markdown), { onWork } = {}) {
  const result = [];
  const work = {
    sourceIdentityAnalysesComputed: 0,
    sourceIdentityAnalysesReused: 0,
  };
  for (const { node, excerpt } of implicitSourcePairs(tree.children)) {
    const context = textFact(
      contextFacts,
      node,
      () => {
        const source = /^source:\s*(.+)$/mu.exec(node.value)?.[1];
        const lines = /^lines:\s*(.+)$/mu.exec(node.value)?.[1];
        const symbol = /^symbol:\s*(.+)$/mu.exec(node.value)?.[1];
        const unitText = node.value
          .split(/\r?\n/u)
          .filter((line) => !/^(?:source|lines):/u.test(line))
          .join("\n");
        return {
          source,
          lines,
          symbol,
          unitDigest: digest(unitText),
          fallbackDigest: digest(JSON.stringify(symbol ?? unitText)),
        };
      },
      work,
    );
    const { source, lines, symbol } = context;
    const content = excerpt
      ? textFact(
          excerptFacts,
          excerpt,
          () => ({
            digest: digest(
              JSON.stringify([
                excerpt.lang ?? "",
                annotationSourceIdentity({
                  text: excerpt.value,
                  language: excerpt.lang,
                  meta: excerpt.meta,
                }),
              ]),
            ),
            legacyDigest: digest(JSON.stringify([excerpt.lang ?? "", excerpt.value])),
          }),
          work,
        )
      : null;
    const basis = excerpt ? "excerpt" : symbol ? "existing-symbol-label" : "existing-context";
    result.push({
      node,
      excerpt,
      source,
      lines,
      anchor: {
        version: 2,
        basis,
        digest: content?.digest ?? context.fallbackDigest,
        unitDigest: context.unitDigest,
      },
      legacyDigest: content?.legacyDigest ?? context.fallbackDigest,
    });
  }
  onWork?.(work);
  return result;
}

function headerPatches(markdown, changes) {
  return changes
    .map(({ node, source }) => {
      const start = markdown.indexOf("\n", node.position.start.offset) + 1;
      const body = markdown.slice(start, node.position.end.offset);
      const match = /^source:[^\r\n]*/mu.exec(body);
      if (!match) throw Error("missing Context source header");
      const at = start + match.index;
      return {
        at,
        end: at + match[0].length,
        text: "source: " + source,
        line: node.position.start.line + 1 + body.slice(0, match.index).split("\n").length - 1,
      };
    })
    .sort((a, b) => a.at - b.at);
}
function applyHeaderPatches(markdown, patches) {
  const output = [];
  let cursor = 0;
  for (const patch of patches) {
    if (patch.at < cursor) throw Error("overlapping implicit source headers");
    output.push(markdown.slice(cursor, patch.at), patch.text);
    cursor = patch.end;
  }
  output.push(markdown.slice(cursor));
  return output.join("");
}
function replaceHeaders(markdown, changes) {
  return applyHeaderPatches(markdown, headerPatches(markdown, changes));
}

// An association hash locates an owner; it cannot authenticate changed code.
// Validate existing excerpts against retained evidence using the same literal-
// preserving, omission-aware mapper as the production renderer. Legacy entries
// without retained evidence are still authenticated by the frozen-source gate.
function excerptMatchesProof(unit, entry) {
  const fragments = entry.targets?.[0]?.resolution?.fragments;
  if (!unit.excerpt || !fragments?.length) return true;
  const source = candidateSafetyProjection(
    fragments.map((fragment) => fragment.text).join("\n"),
    unit.excerpt.value,
  );
  const language = unit.excerpt.lang ?? "text";
  try {
    const prepared = prepareSourceLines(source, language);
    const shown = prepareSourceLines(unit.excerpt.value, language).rows;
    // Source-comment quotations have no semantic tokens. They still require
    // the complete retained comment text, not the empty code-only identity.
    // An explanation may follow a semicolon; it must not replace the quoted
    // prefix or turn a different comment into an apparently verified owner.
    if (
      shown.some((row) => row.kind === "comment") &&
      shown.every((row) => row.blank || row.kind === "comment") &&
      prepared.rows.every((row) => row.blank || row.kind === "comment")
    ) {
      return (
        shown.length === prepared.rows.length &&
        shown.every((row, index) => {
          const original = prepared.rows[index];
          if (row.blank || original.blank) return row.blank && original.blank;
          const quote = original.raw.trim(),
            display = row.raw.trim();
          return (
            quote.length > 0 &&
            display.startsWith(quote) &&
            (display.length === quote.length || /^[ \t]*[；;]/u.test(display.slice(quote.length)))
          );
        })
      );
    }
    const mapped = mapExcerptLines(
      unit.excerpt.value,
      source,
      `L1-L${prepared.rows.length}`,
      language,
      prepared,
      unit.excerpt.meta ?? "",
    );
    return mapped.some(([, row]) => row.segments.length > 0);
  } catch {
    return false;
  }
}

/** Produce transient references for the existing IR. Never expose these in authored Markdown. */
export function resolveImplicitSourceBindings(
  markdown,
  metadata,
  { allowUnbound = false, units, onWork } = {},
) {
  if (!/^source:\s*(?!ref:)(?:\S.*)$/mu.test(markdown)) return [];
  const changes = [],
    missing = [],
    seen = new Map(),
    legacySeen = new Map(),
    used = new Set();
  const nativeMetadata = isCertifiedImmutable(metadata);
  const work = {
    implicitBindingIndexBuilt: 0,
    implicitBindingIndexReused: 0,
    implicitProofMatchesComputed: 0,
    implicitProofMatchesReused: 0,
  };
  let index = nativeMetadata && bindingIndexes.get(metadata);
  if (!index) {
    index = new Map();
    for (const [id, entry] of Object.entries(metadata?.references ?? {})) {
      if (entry.kind !== "context" || !entry.implicit) continue;
      const key = JSON.stringify([entry.implicit.source, entry.implicit.basis, entry.implicit.digest]);
      const rows = index.get(key) ?? [];
      rows.push([id, entry]);
      index.set(key, rows);
    }
    if (nativeMetadata) bindingIndexes.set(metadata, index);
    work.implicitBindingIndexBuilt++;
  } else work.implicitBindingIndexReused++;
  const invocationMatches = new WeakMap();
  const matchesProof = (unit, entry) => {
    let local = invocationMatches.get(unit);
    if (local?.has(entry)) {
      work.implicitProofMatchesReused++;
      return local.get(entry);
    }
    const origin = nativeMetadata && unit.excerpt && syntaxTextOrigin(unit.excerpt);
    let matches = origin ? proofMatches.get(entry) : null;
    if (matches?.has(origin)) {
      work.implicitProofMatchesReused++;
      return matches.get(origin);
    }
    work.implicitProofMatchesComputed++;
    // This proves excerpt/evidence correspondence only. Current frozen-source
    // admission and explanation review remain independent, mandatory consumers.
    const result = excerptMatchesProof(unit, entry);
    if (!local) {
      local = new Map();
      invocationMatches.set(unit, local);
    }
    local.set(entry, result);
    if (origin) {
      if (!matches) {
        matches = new WeakMap();
        proofMatches.set(entry, matches);
      }
      matches.set(origin, result);
    }
    return result;
  };
  for (const unit of units ?? implicitSourceUnits(markdown)) {
    if (!unit.source || unit.source.startsWith("ref:") || unit.lines) continue;
    const key = JSON.stringify([unit.source, unit.anchor.basis, unit.anchor.digest]),
      ordinal = seen.get(key) ?? 0;
    const legacyKey = JSON.stringify([unit.source, unit.anchor.basis, unit.legacyDigest]),
      legacyOrdinal = legacySeen.get(legacyKey) ?? 0;
    legacySeen.set(legacyKey, legacyOrdinal + 1);
    let candidateOrdinal = ordinal;
    let candidates = index.get(key) ?? [];
    if (!candidates.length) {
      // Exact v1 associations remain readable. A changed annotation may only
      // recover a legacy association when the ENTIRE proven source range has
      // identical code. This proves location only: retain source identity
      // and use the unit fingerprint to disambiguate existing associations,
      // not to record explanation approval. Subsets/duplicates are never guessed.
      candidates = index.get(legacyKey) ?? [];
      if (candidates.length) candidateOrdinal = legacyOrdinal;
      if (!candidates.length && unit.excerpt) {
        const code = JSON.stringify(
          annotationSourceIdentity({
            text: unit.excerpt.value,
            language: unit.excerpt.lang,
            meta: unit.excerpt.meta,
          }),
        );
        const proven = Object.entries(metadata?.references ?? {}).filter(([, entry]) => {
          const previous = entry.implicit,
            target = entry.targets?.[0];
          if (
            ![1, 2].includes(previous?.version) ||
            previous.source !== unit.source ||
            previous.basis !== "excerpt" ||
            !target?.resolution?.fragments?.length
          )
            return false;
          const original = candidateSafetyProjection(
            target.resolution.fragments.map((fragment) => fragment.text).join("\n"),
            unit.excerpt.value,
          );
          return (
            JSON.stringify(
              annotationSourceIdentity({
                text: original,
                language: unit.excerpt.lang,
              }),
            ) === code
          );
        });
        const unchangedOwners = proven.filter(
          ([, entry]) => entry.implicit.unitDigest === unit.anchor.unitDigest,
        );
        const matches = unchangedOwners.length === 1 ? unchangedOwners : proven;
        if (matches.length === 1 && !used.has(matches[0][0])) {
          candidates = matches;
          candidateOrdinal = matches[0][1].implicit.ordinal ?? 0;
        }
      }
    }
    seen.set(key, ordinal + 1);
    // An exact persisted anchor identifies the authored excerpt, which may
    // intentionally elide lines from its proven frozen range. Requiring it to
    // equal that entire range rejects unchanged, already bound excerpts.
    // Only recovering an unknown/changed anchor requires whole-range code
    // identity (above). Source evidence is authenticated by the source verifier.
    // Filter invalid old owners before ordinal disambiguation: a stale owner
    // must neither claim a changed excerpt nor shadow its newly verified owner.
    candidates = candidates.filter(([, entry]) => matchesProof(unit, entry));
    const exact = candidates.filter(([, entry]) => entry.implicit.ordinal === candidateOrdinal);
    const candidate =
      exact.length === 1
        ? exact[0]
        : candidates.every(([, entry]) => entry.implicit.ordinal === undefined)
          ? candidates[candidateOrdinal]
          : candidates.length === 1 && candidateOrdinal === 0
            ? candidates[0]
            : null;
    if (!candidate || !matchesProof(unit, candidate[1])) {
      missing.push({
        source: unit.source,
        line: unit.node.position.start.line,
        reason: candidates.length ? "review-association-required" : "unbound",
      });
      continue;
    }
    changes.push({ node: unit.node, id: candidate[0] });
    used.add(candidate[0]);
  }
  if (missing.length && !allowUnbound) {
    const error = Error(
      "implicit source binding needs maintenance: " +
        missing
          .map(
            (item) =>
              item.source +
              ":" +
              item.line +
              " (" +
              item.reason +
              "; known=" +
              [...index.keys()].length +
              ")",
          )
          .join(", "),
    );
    error.sourceUnits = missing;
    throw error;
  }
  onWork?.(work);
  return changes;
}

/** Compatibility serializer; compilation may consume the association directly. */
export function internalizeSourceBindings(markdown, metadata, options) {
  return replaceHeaders(
    markdown,
    resolveImplicitSourceBindings(markdown, metadata, options).map(({ node, id }) => ({
      node,
      source: "ref:" + id,
    })),
  );
}

/** Lossless migration of proven bindings. Excerpt hashes are implementation details only. */
export function externalizeSourceBindings(markdown, metadata) {
  const next = structuredClone(metadata),
    changes = [],
    groups = new Map(),
    seen = new Map();
  let changed = false;
  for (const [id, entry] of Object.entries(next.references))
    if (entry.kind === "context" && entry.implicit) {
      const key = JSON.stringify([entry.implicit.source, entry.implicit.basis, entry.implicit.digest]);
      groups.set(key, [...(groups.get(key) ?? []), [id, entry]]);
    }
  for (const unit of implicitSourceUnits(markdown)) {
    let id,
      entry,
      source = unit.source;
    if (source?.startsWith("ref:")) {
      id = source.slice(4);
      entry = next.references[id];
      if (!entry || entry.kind !== "context") throw Error("missing Context binding: " + id);
      if (!excerptMatchesProof(unit, entry))
        throw Error("implicit source migration cannot replace retained source evidence: " + id);
      source = entry.targets[0].source;
    }
    if (!source) continue;
    const key = JSON.stringify([source, unit.anchor.basis, unit.anchor.digest]),
      ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    if (!entry) {
      const candidates = (
        groups.get(key) ??
        groups.get(JSON.stringify([source, unit.anchor.basis, unit.legacyDigest])) ??
        []
      ).filter(([, candidate]) => excerptMatchesProof(unit, candidate));
      entry =
        candidates.find(([, candidate]) => candidate.implicit.ordinal === ordinal)?.[1] ??
        (candidates.every(([, candidate]) => candidate.implicit.ordinal === undefined)
          ? candidates[ordinal]?.[1]
          : null);
      if (!entry) continue;
    }
    const anchor = { ...unit.anchor, source, ordinal };
    if (JSON.stringify(entry.implicit) !== JSON.stringify(anchor)) changed = true;
    entry.implicit = anchor;
    if (unit.source.startsWith("ref:")) changes.push({ node: unit.node, source });
  }
  const surfaced = replaceHeaders(markdown, changes);
  const rebound = internalizeSourceBindings(surfaced, next, {
    allowUnbound: true,
  });
  if (rebound !== markdown) {
    const beforeRows = markdown.split("\n"),
      afterRows = rebound.split("\n");
    const line = beforeRows.findIndex((row, index) => row !== afterRows[index]);
    const ref = /^source:\s*ref:(\S+)/u.exec(beforeRows[line])?.[1];
    const unit = implicitSourceUnits(markdown).find((item) => item.source === "ref:" + ref);
    const fragments = next.references[ref]?.targets?.[0]?.resolution?.fragments;
    const expected =
      unit?.excerpt &&
      annotationSourceIdentity({
        text: unit.excerpt.value,
        language: unit.excerpt.lang,
        meta: unit.excerpt.meta,
      });
    const actual =
      fragments &&
      unit?.excerpt &&
      annotationSourceIdentity({
        text: fragments.map((part) => part.text).join("\n"),
        language: unit.excerpt.lang,
        meta: unit.excerpt.meta,
      });
    const mismatch = expected && actual && expected.findIndex((row, index) => row !== actual[index]);
    const detail =
      mismatch >= 0
        ? "; code identity row " +
          (mismatch + 1) +
          ": " +
          JSON.stringify(expected[mismatch]) +
          " != " +
          JSON.stringify(actual[mismatch])
        : "";
    throw Error(
      "implicit source migration is ambiguous or changed the document at line " +
        (line + 1) +
        ": " +
        beforeRows[line] +
        " -> " +
        afterRows[line] +
        detail,
    );
  }
  return { markdown: surfaced, metadata: next, changed };
}
