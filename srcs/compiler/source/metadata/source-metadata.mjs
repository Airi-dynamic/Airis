import { currentObservation } from "../../../platform/task-progress.mjs";
/** Per-document provenance. Expansion feeds the existing Context/source IR. */
import path from "node:path";
import { documentLocation } from "../../../scripts/project-location.mjs";
import { safetyFailure } from "../../authoring/comments/gate-policy.mjs";
import {
  loadSourceMetadata,
  storeSourceMetadata,
  authenticateSourceMetadataObjects,
} from "./source-object-store.mjs";
import { lstat } from "node:fs/promises";
import { parseDocument, stringify, visit } from "yaml";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { relativePath } from "../../symbols/symbols-contract.mjs";
import { hydrateMetadata, compactMetadata, frozenRangeResolution } from "./source-metadata-storage.mjs";
import { implicitSourceUnits, resolveImplicitSourceBindings } from "../bindings/source-implicit.mjs";
import { sourceMarkdownAst } from "../../authoring/maintenance/source-markdown-ast.mjs";
import { sourceBlockChunks } from "../bindings/source-projection.mjs";
import { resolveSourceMetadata, expandSourceMetadata } from "./source-metadata-model.mjs";
export { resolveSourceMetadata, expandSourceMetadata };
export {
  captureSourceProjection,
  relocateSourceProjection,
  sourceBindingAt,
  hasSourceBindings,
} from "../bindings/source-projection.mjs";

// Durable, tool-maintained inputs: commit these together with their documents.
export const SOURCE_METADATA_DIRECTORY = "config/source-locks";
const reportedLegacyRoots = new Set();
export async function assertSourceLockLayout(root) {
  const legacy = await lstat(path.join(root, "generated/source-metadata")).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (legacy?.isSymbolicLink()) throw Error("unsafe legacy source lock path: symbolic link");
  if (legacy && !reportedLegacyRoots.has(root)) {
    reportedLegacyRoots.add(root);
    console.warn(
      "[source:maintenance] legacy source locks are ignored; canonical config/source-locks remains authoritative",
    );
  }
}
export function sourceMetadataPath(file) {
  const location = documentLocation(file);
  if (!location?.relative.endsWith(".md")) throw Error(`document is outside docs/: ${file}`);
  return path.join(location.root, SOURCE_METADATA_DIRECTORY, location.relative.replace(/\.md$/u, ".yaml"));
}
export function sourceDocumentPath(file, root) {
  const directory = path.join(root, SOURCE_METADATA_DIRECTORY),
    relative = path.relative(directory, path.resolve(file));
  if (
    !relative ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative) ||
    !relative.endsWith(".yaml")
  )
    throw Error(`metadata is outside generated source directory: ${file}`);
  return path.join(root, "docs", relative.replace(/\.yaml$/u, ".md"));
}
const idPattern = /^[a-z][a-z0-9-]{0,95}$/u;
const proofRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const proofFields = (value, fields) =>
  proofRecord(value) && Object.keys(value).every((key) => fields.includes(key));
function addressedProofShape(value) {
  if (
    !proofFields(value, ["version", "references", "retiredReferences"]) ||
    value.version !== 4 ||
    !proofRecord(value.references)
  )
    return false;
  for (const [id, entry] of Object.entries(value.references))
    if (
      !idPattern.test(id) ||
      !proofFields(entry, ["source", "lines", "project", "revision", "object"]) ||
      typeof entry.source !== "string" ||
      typeof entry.lines !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entry.object ?? "")
    )
      return false;
  if (value.retiredReferences !== undefined) {
    if (!proofRecord(value.retiredReferences)) return false;
    for (const [id, entry] of Object.entries(value.retiredReferences))
      if (
        !idPattern.test(id) ||
        !proofFields(entry, ["object"]) ||
        !/^[a-f0-9]{64}$/u.test(entry.object ?? "")
      )
        return false;
  }
  return true;
}
/** Used only after an exact successful proof admitted these YAML bytes. Its
 * structure was validated then; current external object evidence is not cached.
 * Unknown/legacy formats, changed witnesses and failures keep the full reader. */
export function authenticateSourceProofMetadata(text, { root, buildOnly = false } = {}) {
  try {
    if (
      authenticateSourceMetadataObjects(text, root, (source) => {
        const document = parseDocument(source, { uniqueKeys: true });
        if (document.errors.length) throw Error(document.errors.map((error) => error.message).join("\n"));
        const value = document.toJS({ maxAliasCount: 0 });
        return addressedProofShape(value) ? value : null;
      })
    )
      return;
  } catch {
    // Preserve the ordinary reader's error and mutable representation rules.
  }
  parseSourceMetadata(text, { root, buildOnly });
}

/** buildOnly changes the returned representation, never durable evidence checks. */
export function parseSourceMetadata(text, { root, buildOnly = false } = {}) {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length) throw Error(document.errors.map((error) => error.message).join("\n"));
  const value = loadSourceMetadata(document.toJS({ maxAliasCount: 0 }), root, { buildOnly });
  if (![1, 2, 3].includes(value?.version) || !value.references || Array.isArray(value.references))
    throw Error("invalid sources metadata version/references");
  hydrateMetadata(value, { buildOnly });
  for (const [id, entry] of Object.entries(value.references)) {
    if (
      !idPattern.test(id) ||
      !["context", "card"].includes(entry.kind) ||
      !Array.isArray(entry.targets) ||
      !entry.targets.length ||
      !/^[a-f0-9]{64}$/u.test(entry.owner ?? "")
    )
      throw Error(`invalid source reference: ${id}`);
    if (entry.kind === "context" && entry.targets.length !== 1)
      throw Error(`Context header requires a single file (multiple ranges allowed): ${id}`);
    if (
      entry.rangeHeaderIndex !== undefined &&
      (entry.kind !== "context" ||
        !Number.isSafeInteger(entry.rangeHeaderIndex) ||
        entry.rangeHeaderIndex < 0)
    )
      throw Error(`invalid source header layout: ${id}`);
    if (
      entry.implicit &&
      (entry.kind !== "context" ||
        ![1, 2].includes(entry.implicit.version) ||
        entry.implicit.source !== entry.targets[0].source ||
        !["excerpt", "existing-symbol-label", "existing-context"].includes(entry.implicit.basis) ||
        !/^[a-f0-9]{64}$/u.test(entry.implicit.digest) ||
        !/^[a-f0-9]{64}$/u.test(entry.implicit.unitDigest) ||
        (entry.implicit.ordinal !== undefined &&
          (!Number.isSafeInteger(entry.implicit.ordinal) || entry.implicit.ordinal < 0)))
    )
      throw Error(`invalid implicit source identity: ${id}`);
    if (
      value.version === 2 &&
      (!Array.isArray(entry.original) ||
        !entry.original.length ||
        !["verified", "unresolved"].includes(entry.binding?.status) ||
        !["unreviewed", "reviewed"].includes(entry.explanation?.status) ||
        typeof entry.explanation?.text !== "string" ||
        digest(entry.explanation.text) !== entry.owner ||
        entry.explanation.digest !== entry.owner)
    )
      throw Error(`missing or corrupt v2 binding/explanation evidence: ${id}`);
    if (
      value.version === 3 &&
      (!Array.isArray(entry.original) ||
        !entry.original.length ||
        !["verified", "unresolved"].includes(entry.binding?.status) ||
        ["explanation", "explanationHistory", "review", "legacyOwner"].some((key) =>
          Object.hasOwn(entry, key),
        ))
    )
      throw Error(`invalid source-only v3 reference: ${id}`);
    for (const target of entry.targets) {
      relativePath(target.source, "source metadata path");
      sourceRanges(target.lines);
      if (target.note !== undefined && (typeof target.note !== "string" || /[\r\n]/u.test(target.note)))
        throw Error(`invalid source note: ${id}`);
    }
  }
  if (value.retiredReferences !== undefined) {
    if (
      !value.retiredReferences ||
      typeof value.retiredReferences !== "object" ||
      Array.isArray(value.retiredReferences)
    )
      throw Error("invalid retired source references");
    for (const [id, archive] of Object.entries(value.retiredReferences)) {
      if (
        value.references[id] ||
        !idPattern.test(id) ||
        !["session-structure-review", "session-source-retirement"].includes(archive?.retirement?.basis) ||
        archive.retirement.snapshotDigest !== digest(canonical(archive.entry))
      )
        throw Error(`corrupt retired source reference: ${id}`);
      // Archived evidence is self-contained and validated by the same rules as
      // active evidence, but is not a current binding or an approved successor.
      parseSourceMetadata(JSON.stringify({ version: value.version, references: { [id]: archive.entry } }));
    }
  }
  if (buildOnly)
    for (const entry of Object.values(value.references)) if (entry.binding) delete entry.binding.priorProject;
  return value;
}
export function sourceRanges(value) {
  if (typeof value !== "string") throw Error("missing source range");
  return value.split(",").map((part) => {
    const match = /^L?(\d+)(?:-L?(\d+))?$/u.exec(part.trim());
    const first = Number(match?.[1]),
      last = Number(match?.[2] ?? match?.[1]);
    if (!match || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first)
      throw Error(`invalid source range: ${value}`);
    return [first, last];
  });
}
export function contexts(md) {
  const found = [];
  const visit = (nodes) => {
    for (const node of nodes) {
      if (node.type === "code" && node.lang === "context") found.push(node);
      else if (node.children) visit(node.children);
    }
  };
  visit(sourceMarkdownAst(md).children);
  return found;
}
function owner(value) {
  return digest(
    value
      .split(/\r?\n/u)
      .filter((line) => !/^\s*(?:@source:|source:|lines:)/u.test(line))
      .join("\n"),
  );
}
function replaceBlocks(md, changes) {
  return [...sourceBlockChunks(md, changes)].join("");
}
export function importSourceMetadata(
  md,
  { metadata = { version: 1, references: {} }, select = () => true, reservedIds = new Set() } = {},
) {
  const references = structuredClone(metadata.references),
    changes = [];
  for (const node of contexts(md)) {
    const source = /^source:\s*(.+)$/mu.exec(node.value)?.[1];
    const lines = /^lines:\s*(.+)$/mu.exec(node.value)?.[1];
    if (
      !source ||
      source.startsWith("ref:") ||
      !lines ||
      !select({ source, lines, line: node.position.start.line })
    )
      continue;
    const identity = owner(node.value);
    let ordinal = 0;
    const add = (kind, targets) => {
      const base = `s-${digest(JSON.stringify([identity, kind, targets, ordinal++])).slice(0, 20)}`;
      let id = base;
      for (let n = 1; Object.hasOwn(references, id) || reservedIds.has(id); n++) id = `${base}-${n}`;
      references[id] = { kind, owner: identity, targets };
      return id;
    };
    const id = add("context", [{ source, lines }]);
    references[id].rangeHeaderIndex = node.value.split(/\r?\n/u).findIndex((line) => /^lines:/u.test(line));
    const value = node.value
      .replaceAll("\r\n", "\n")
      .replace(/^source:\s*.+$/mu, `source: ref:${id}`)
      .replace(/^lines:\s*.+\n?/mu, "");
    changes.push({ node, value });
  }
  return { markdown: replaceBlocks(md, changes), metadata: { ...metadata, references } };
}
/** Authored card citations are prose, not managed source bindings. Read legacy
 * card references only to restore their complete inline text without guessing. */
export function restoreInlineSources(markdown, metadata) {
  if (!/^[ \t]*@source:[ \t]*ref:/mu.test(markdown)) return { markdown, metadata, restored: 0 };
  const before = expandSourceMetadata(markdown, metadata).markdown;
  const restored = expandSourceMetadata(markdown, metadata, { inlineOnly: true });
  const next = structuredClone(metadata);
  for (const id of restored.used) delete next.references[id];
  if (expandSourceMetadata(restored.markdown, next).markdown !== before)
    throw Error("inline source restoration changed expanded document");
  return { markdown: restored.markdown, metadata: next, restored: restored.used.length };
}

/** Evidence reader must consume the locked snapshot, not mutable checkout text. */
export async function verifySourceMetadata(
  md,
  metadata,
  readSource,
  { establish = false, onSourcePlan } = {},
) {
  const observation = currentObservation();
  observation?.current("来源绑定", "解析引用与源码范围");
  observation?.opaque("Markdown/来源解析为单次同步计算，未提供内部行计数");
  // Resolve the original syntax once. Rewriting a multi-megabyte document's
  // source headers and parsing that copy provides no extra source evidence.
  const units = implicitSourceUnits(md),
    implicitBindings = resolveImplicitSourceBindings(md, metadata, { units }),
    plan = resolveSourceMetadata(md, metadata, { units, implicitBindings }),
    { used } = plan,
    next = structuredClone(metadata),
    todos = [],
    owners = new Map();
  for (const unit of plan.units)
    for (const id of unit.referenceIds) owners.set(id, (owners.get(id) ?? 0) + 1);
  onSourcePlan?.(plan);
  for (const id of Object.keys(metadata.references)) {
    if (!used.includes(id)) todos.push({ id, reason: "orphan-reference" });
    if ((owners.get(id) ?? 0) > 1) todos.push({ id, reason: "duplicate-reference-owner" });
  }
  const meter = observation?.meter("references", {
    unit: "源码范围",
    total: used.reduce((sum, id) => sum + next.references[id].targets.length, 0),
  });
  for (const id of used)
    for (const target of next.references[id].targets) {
      observation?.current(target.source, "核验冻结源码范围");
      try {
        let current, resolution;
        try {
          current = await readSource(target);
          resolution = frozenRangeResolution(current, sourceRanges(target.lines));
        } catch (error) {
          if (safetyFailure(error) || error.name === "AbortError") throw error;
          todos.push({
            id,
            source: target.source,
            reason: "source-verification-failed",
            error: error.message,
            code: error.code,
          });
          continue;
        }
        if (establish) target.resolution = resolution;
        else if (canonical(target.resolution) !== canonical(resolution)) {
          const previous = target.resolution;
          const sameIdentity =
            previous &&
            ["project", "revision", "file", "variant"].every(
              (key) => (previous[key] ?? null) === (resolution[key] ?? null),
            ) &&
            (previous.configurationDigest === resolution.configurationDigest ||
              (current.acceptsConfigurationDigest?.(previous.configurationDigest) ??
                current.compatibleConfigurationDigests?.has(previous.configurationDigest)));
          if (sameIdentity && canonical(previous.fragments) === canonical(resolution.fragments)) {
            // Recalculate derived proof only; author bindings and line ranges
            // stay untouched and no commit/configuration is guessed.
            target.resolution = resolution;
            continue;
          }
          todos.push({
            id,
            source: target.source,
            reason: "source-or-binding-changed",
            previous: target.resolution,
            current: resolution,
          });
        }
      } finally {
        meter?.add();
      }
    }
  return { metadata: next, todos, references: used.length };
}

export const stringifySourceMetadata = (value, { root } = {}) => {
  // The reader intentionally rejects all YAML aliases. Shared in-memory
  // arrays in retirement records must not make our own writer emit anchors.
  let yaml = stringify(root ? storeSourceMetadata(value, root) : compactMetadata(value), {
    lineWidth: 0,
    aliasDuplicateObjects: false,
  });
  // yaml emits indentation on an empty first line in literal scalars. Remove
  // only that presentation indentation, not whitespace belonging to evidence.
  // Visit actual YAML nodes: a regexp over the whole document would also
  // rewrite YAML examples embedded inside source or explanation strings.
  const removals = [];
  visit(parseDocument(yaml, { keepSourceTokens: true }), {
    Scalar(_key, node) {
      const token = node.srcToken;
      if (token?.type !== "block-scalar" || !node.value?.startsWith?.("\n")) return;
      const spaces = /^ +(?=\n)/u.exec(token.source)?.[0];
      if (!spaces) return;
      const last = token.props.at(-1);
      removals.push([last.offset + last.source.length, spaces.length]);
    },
  });
  for (const [start, length] of removals.sort((a, b) => b[0] - a[0]))
    yaml = yaml.slice(0, start) + yaml.slice(start + length);
  return yaml;
};
