/** Durable evidence is deduplicated inside generated metadata, never cache-only. */
import { digest, canonical } from "../../storage/content-identity.mjs";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sourceMarkdownAst } from "../../authoring/maintenance/source-markdown-ast.mjs";

export const SOURCE_STORAGE = "deduplicated-deflate/1";
const preparedSources = new WeakMap();
/** Preserve an authenticated position when the complete file is unchanged.
 * A repeated short fragment elsewhere is not ambiguity in that case. The
 * caller must first validate the source/build epoch transition. */
export function retainedSourceMatches(previous, text, matcher) {
  const unchanged = previous.sourceDigest === digest(text);
  const rows = unchanged ? text.split("\n") : null;
  return previous.fragments.map((fragment) =>
    unchanged && rows.slice(fragment.first - 1, fragment.last).join("\n") === fragment.text
      ? [{ first: fragment.first, last: fragment.last }]
      : matcher(fragment.text),
  );
}
export function frozenRangeResolution(current, ranges) {
  let prepared = preparedSources.get(current);
  if (!prepared) {
    prepared = { rows: current.text.split("\n"), hash: digest(current.text), ranges: new Map() };
    preparedSources.set(current, prepared);
  }
  const key = JSON.stringify(ranges);
  if (!prepared.ranges.has(key))
    prepared.ranges.set(
      key,
      ranges.map(([first, last]) => {
        if (last > prepared.rows.length) throw Error(`source range exceeds frozen file: L${first}-L${last}`);
        const text = prepared.rows.slice(first - 1, last).join("\n");
        return { first, last, text, digest: digest(text) };
      }),
    );
  return { ...current.identity, sourceDigest: prepared.hash, fragments: prepared.ranges.get(key) };
}

function ownerRecords(markdown, legacy = false, tree) {
  const result = new Map();
  function visit(nodes) {
    for (const node of nodes) {
      if (node.type !== "code" || node.lang !== "context") {
        if (node.children) visit(node.children);
        continue;
      }
      const lines = node.value.split(/\r?\n/u);
      const boundaries = [];
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*(?:item|step|branch)(?:\s+[^:]+)?:/u.test(lines[i])) {
          const indent = lines[i].match(/^\s*/u)[0].length;
          let end = i + 1;
          while (end < lines.length && (!lines[end].trim() || lines[end].match(/^\s*/u)[0].length > indent))
            end++;
          boundaries.push({ start: i, end });
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const match = /^\s*(source|@source):\s*ref:(\S+)\s*$/u.exec(lines[i]);
        if (!match) continue;
        const card = match[1] === "@source" && boundaries.filter((b) => b.start <= i && b.end > i).at(-1);
        // Unstructured entry/exit cards use their containing section, not sibling sections.
        let start = card ? card.start : 0,
          end = card ? card.end : lines.length;
        if (match[1] === "@source" && !card) {
          for (let j = i - 1; j >= 0; j--)
            if (/^[a-z_]+:/u.test(lines[j])) {
              start = j;
              break;
            }
          for (let j = i + 1; j < lines.length; j++)
            if (/^[a-z_]+:/u.test(lines[j])) {
              end = j;
              break;
            }
        }
        const text = lines
          .slice(start, end)
          // Inline card citations are now authored prose, not separate managed
          // owners. The Context owner must include every item/step/branch and
          // its citation notes; otherwise changing a failure condition inside
          // an item leaves the owner locator unchanged. Card owners still omit
          // their own reference directive, but do not exempt their parent.
          .filter((line, offset) =>
            legacy
              ? !/^\s*(?:@source:|source:|lines:)/u.test(line) &&
                (match[1] !== "source" || !boundaries.some((b) => b.start <= offset && b.end > offset))
              : !/^\s*(?:source:|lines:)/u.test(line) &&
                (match[1] === "source" || !/^\s*@source:/u.test(line)),
          )
          .join("\n");
        const record = {
          digest: digest(text),
          text,
          line: node.position.start.line + i + 1,
          kind: match[1] === "source" ? "context" : "card",
        };
        result.set(match[2], [...(result.get(match[2]) ?? []), record]);
      }
    }
  }
  visit((tree ?? sourceMarkdownAst(markdown)).children);
  return result;
}

export function referenceOwners(markdown, { tree } = {}) {
  return ownerRecords(markdown, false, tree);
}

export function upgradeMetadata(markdown, metadata) {
  const next = structuredClone(metadata),
    owners = referenceOwners(markdown);
  next.version = 3;
  for (const [id, entry] of Object.entries(next.references)) {
    const owner = owners.get(id);
    if (owner?.length !== 1) throw Error(`non-unique owner: ${id}`);
    entry.owner = owner[0].digest;
    removeExplanationState(entry);
    entry.original ??= structuredClone(
      entry.targets.map(({ source, lines, note }) => ({ source, lines, ...(note ? { note } : {}) })),
    );
    entry.binding ??= { status: "verified", basis: "lossless-explicit-import" };
  }
  return migrateSourceOnlyMetadata(next);
}

/** Format migration only: no source resolution, relocation or approval. */
export function migrateSourceOnlyMetadata(metadata) {
  if (![2, 3].includes(metadata.version)) throw Error("v1 requires verified source maintenance first");
  const next = structuredClone(metadata);
  next.version = 3;
  for (const entry of Object.values(next.references)) removeExplanationState(entry);
  for (const archive of Object.values(next.retiredReferences ?? {})) {
    removeExplanationState(archive.entry);
    delete archive.retirement.facts;
    archive.retirement.basis = "session-source-retirement";
    archive.retirement.snapshotDigest = digest(canonical(archive.entry));
  }
  return next;
}

function removeExplanationState(entry) {
  for (const field of ["explanation", "explanationHistory", "review", "legacyOwner"]) delete entry[field];
}

function bindingEvidenceEntries(metadata) {
  return [
    ...Object.values(metadata.references ?? {}),
    ...Object.values(metadata.retiredReferences ?? {}).map((archive) => archive.entry),
  ];
}

export function hydrateMetadata(metadata, { buildOnly = false } = {}) {
  if (![2, 3].includes(metadata.version)) return metadata;
  for (const [key, encoded] of Object.entries(metadata.evidence ?? {})) {
    if (typeof encoded === "string") continue;
    if (
      encoded?.encoding !== "deflate-base64" ||
      !Number.isSafeInteger(encoded.bytes) ||
      encoded.bytes < 1 ||
      encoded.bytes > 64 * 1024 * 1024 ||
      typeof encoded.data !== "string"
    )
      throw Error("invalid compressed source evidence");
    const bytes = inflateRawSync(Buffer.from(encoded.data, "base64"), { maxOutputLength: encoded.bytes });
    if (bytes.length !== encoded.bytes || digest(bytes) !== key)
      throw Error("corrupt compressed source evidence");
    metadata.evidence[key] = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  for (const [key, resolution] of Object.entries(metadata.resolutions ?? {}))
    if (digest(canonical(resolution)) !== key) throw Error("corrupt shared source resolution");
  for (const entry of Object.values(metadata.references))
    for (const target of entry.targets ?? []) {
      if (target.resolutionRef) {
        if (!metadata.resolutions?.[target.resolutionRef]) throw Error("missing shared source resolution");
        target.resolution = structuredClone(metadata.resolutions[target.resolutionRef]);
        delete target.resolutionRef;
      }
    }
  for (const [key, text] of Object.entries(metadata.evidence ?? {}))
    if (typeof text !== "string" || digest(text) !== key) throw Error(`corrupt durable evidence: ${key}`);
  // A reviewed historical project can be hundreds of KiB. Store it once in
  // the same durable, digest-checked evidence table as source fragments, not
  // once per excerpt. Hydrate before archive digest or review validation.
  // Build consumers never use active history, but its durable evidence must
  // still be authenticated. Archives retain full fresh objects for snapshot checks.
  const activeEntries = buildOnly ? new Set(Object.values(metadata.references)) : null,
    historicalProjects = new Map();
  for (const entry of bindingEvidenceEntries(metadata)) {
    const binding = entry?.binding,
      key = binding?.priorProjectEvidence;
    if (key === undefined) continue;
    if (
      binding.priorProject !== undefined ||
      !/^[a-f0-9]{64}$/u.test(key) ||
      typeof metadata.evidence?.[key] !== "string"
    )
      throw Error("missing/ambiguous historical project evidence");
    const encoded = metadata.evidence[key];
    let project = historicalProjects.get(key);
    if (!buildOnly || !historicalProjects.has(key)) {
      project = JSON.parse(encoded);
      if (!project || typeof project !== "object" || Array.isArray(project) || canonical(project) !== encoded)
        throw Error("invalid historical project evidence");
      if (buildOnly) historicalProjects.set(key, project);
    }
    if (!buildOnly || !activeEntries.has(entry))
      binding.priorProject = buildOnly ? structuredClone(project) : project;
    delete binding.priorProjectEvidence;
  }
  for (const entry of Object.values(metadata.references)) {
    for (const target of entry.targets ?? [])
      for (const fragment of target.resolution?.fragments ?? []) {
        fragment.text ??= metadata.evidence?.[fragment.digest];
        if (typeof fragment.text !== "string" || digest(fragment.text) !== fragment.digest)
          throw Error("missing/corrupt source fragment evidence");
      }
    if (entry.explanation?.evidence) {
      entry.explanation.text = metadata.evidence?.[entry.explanation.evidence];
      if (typeof entry.explanation.text !== "string") throw Error("missing explanation evidence");
    }
  }
  return metadata;
}

export function compactMetadata(value) {
  if (![2, 3].includes(value.version)) return value;
  const next = structuredClone(value),
    evidence = {},
    resolutions = {};
  const put = (text) => {
    const key = digest(text);
    evidence[key] = text;
    return key;
  };
  for (const entry of bindingEvidenceEntries(next)) {
    const binding = entry?.binding;
    if (binding?.priorProject === undefined) continue;
    if (
      !binding.priorProject ||
      typeof binding.priorProject !== "object" ||
      Array.isArray(binding.priorProject) ||
      binding.priorProjectEvidence !== undefined
    )
      throw Error("ambiguous historical project evidence");
    binding.priorProjectEvidence = put(canonical(binding.priorProject));
    delete binding.priorProject;
  }
  for (const entry of Object.values(next.references)) {
    for (const target of entry.targets) {
      for (const fragment of target.resolution?.fragments ?? []) {
        if (fragment.text !== undefined) {
          fragment.digest = put(fragment.text);
          delete fragment.text;
        }
      }
      if (target.resolution) {
        const key = digest(canonical(target.resolution));
        resolutions[key] = target.resolution;
        target.resolutionRef = key;
        delete target.resolution;
      }
    }
    if (entry.explanation?.text !== undefined) {
      entry.explanation.evidence = put(entry.explanation.text);
      delete entry.explanation.text;
    }
  }
  next.storage = SOURCE_STORAGE;
  next.resolutions = Object.fromEntries(Object.entries(resolutions).sort(([a], [b]) => a.localeCompare(b)));
  next.evidence = Object.fromEntries(
    Object.entries(evidence)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, text]) => {
        const bytes = Buffer.from(text),
          data = bytes.length >= 512 ? deflateRawSync(bytes).toString("base64") : null;
        return [
          key,
          data && data.length + 96 < bytes.length
            ? { encoding: "deflate-base64", bytes: bytes.length, data }
            : text,
        ];
      }),
  );
  return next;
}

export function sameBuildContext(a, b) {
  const omit = ({ sourceDigest, fragments, file, revision, ...rest }) => rest;
  return canonical(omit(a)) === canonical(omit(b));
}

/** One line index per immutable file; avoids slicing every range at every position. */
export function snippetMatcher(text) {
  const rows = text.split("\n"),
    firstLines = new Map(),
    memo = new Map();
  rows.forEach((line, i) => firstLines.set(line, [...(firstLines.get(line) ?? []), i]));
  return (snippet) => {
    if (memo.has(snippet)) return memo.get(snippet);
    const parts = snippet.split("\n"),
      matches = [];
    for (const i of firstLines.get(parts[0]) ?? [])
      if (parts.every((line, n) => rows[i + n] === line))
        matches.push({ first: i + 1, last: i + parts.length });
    memo.set(snippet, matches);
    return matches;
  };
}
