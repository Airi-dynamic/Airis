/** Pure merger/capability policy shared by full and source-scoped collectors. */
import { keyOf, canonical } from "../../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../../storage/store.mjs";
import { SYMBOL_ACTIONS } from "../symbols-contract.mjs";
import { isDeferredRaw } from "../../reader/proofs/reader-raw-pages.mjs";
import { encodeInputRecord, restoreInputRecord } from "../../navigation/inputs/navigation-input-codec.mjs";
const PROJECTION_RECORD_ENCODING = "navigation-input-envelope/1";

/** Legacy JSON remains readable, but cannot reconstruct lost field presence.
 * Unknown encodings must miss the optional cache, never guess at a payload. */
export function decodeMonolithicProjection(bytes, recordEncoding) {
  const value = JSON.parse(bytes);
  if (recordEncoding === undefined) return value;
  if (recordEncoding !== PROJECTION_RECORD_ENCODING) throw Error("unknown projection record encoding");
  return restoreInputRecord(value);
}
/** Imported languages have real queried ranges but no authored compilation
 * seeds. Count only proven queries, never source-only delivered dependencies. */
export function scopedCoverageFiles(language, files, scopes) {
  return [...new Set(scopes.flatMap((scope) => scope.files))]
    .filter((name) => files[name]?.language === language && files[name]?.semanticScope?.ranges?.length)
    .sort();
}

/** Sibling partial units of one language (for example separate go.mod roots)
 * deliver the same frozen file in different roles: a queried seed in one unit,
 * a navigation target in another. Keep the strongest queried scope; a later
 * unit must never downgrade a seed to source-only delivery. */
export function mergeDeliveredFile(prior, next) {
  if (!prior) return next;
  if (prior.hash !== next.hash) throw Error("conflicting frozen delivery");
  const rank = (file) => ({ full: 2, ranges: 1 })[file.semanticScope?.status] ?? 0;
  if (rank(prior) > rank(next)) return prior;
  if (rank(prior) === 1 && rank(next) === 1) {
    const ranges = [...prior.semanticScope.ranges, ...next.semanticScope.ranges].sort(
      (a, b) => a[0] - b[0] || a[1] - b[1],
    );
    const merged = [];
    for (const [start, end] of ranges) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return { ...next, semanticScope: { ...next.semanticScope, ranges: merged } };
  }
  return next;
}

/** One published per-language contract may come from several partial units.
 * They must agree on every action: a second unit never silently widens or
 * narrows the first. Scoped details from each unit are retained. */
export function admitPartialCapability({ coverage, providers, units }, id, language, identity, normalized) {
  if (!providers[language]) {
    coverage[language] = { status: "partial", files: 0, ...normalized };
    units[language] = [identity];
    providers[language] = identity;
    return;
  }
  const prior = coverage[language];
  if (
    !units[language] ||
    units[language].includes(identity) ||
    canonical(prior.actions) !== canonical(normalized.actions)
  )
    throw Error(`${id}: duplicate partial provider for ${language}`);
  if (normalized.details)
    coverage[language] = { ...prior, details: mergeCapabilityDetails(prior.details, normalized.details) };
  units[language] = [...units[language], identity];
  providers[language] = keyOf([...units[language]].sort());
}

/** Sibling partial units (one per go.mod root) may each query the same frozen
 * file: as a seed in its own unit and as a navigation target in another. A
 * file's answers come from the unit that seeds it; elsewhere the first unit to
 * answer a token keeps it, so one token never carries two units' symbols. */
export function admitPartialAnswerUnit(unit, owner, index) {
  if (!Array.isArray(unit.seeds) || !Array.isArray(unit.occurrences) || !Array.isArray(unit.hovers))
    throw Error("partial unit omitted its seed/answer arrays");
  // Validate the new unit without replaying all previously accepted answers.
  // The caller journals these writes, so a later capability failure releases
  // this unit's seed claims along with all its other staged contributions.
  for (const name of unit.seeds) {
    if (typeof name !== "string" || !name) throw Error("invalid partial seed");
    if (owner.has(name)) throw Error(`seeds overlap another partial unit: ${name}`);
    owner.set(name, index);
  }
  for (const items of [unit.occurrences, unit.hovers])
    for (const item of items)
      if (!item || typeof item !== "object" || typeof item.file !== "string")
        throw Error("invalid partial answer");
}
export function mergePartialAnswers(units) {
  const owner = new Map();
  for (const [index, unit] of units.entries())
    for (const name of unit.seeds) {
      if (owner.has(name)) throw Error(`seeds overlap another partial unit: ${name}`);
      owner.set(name, index);
    }
  const claimed = new Map(),
    occurrences = [],
    hovers = [],
    dropped = new Set();
  const admit = (index, file, key) => {
    if (owner.has(file) && owner.get(file) !== index) return false;
    const holder = claimed.get(key);
    if (holder !== undefined && holder !== index) return false;
    claimed.set(key, index);
    return true;
  };
  for (const [index, unit] of units.entries()) {
    for (const item of unit.occurrences)
      if (admit(index, item.file, `o\0${item.file}\0${item.start}\0${item.end}\0${item.role}`))
        occurrences.push(item);
      else if (item.symbol !== undefined) dropped.add(item.symbol);
    for (const item of unit.hovers)
      if (admit(index, item.file, `h\0${item.file}\0${item.queryOffset ?? item.start}`)) hovers.push(item);
  }
  // Symbols reachable only through a superseded token are not published.
  for (const item of occurrences) dropped.delete(item.symbol);
  return { occurrences, hovers, dropped };
}

/** Added dependency targets cannot cancel omitted original project files. */
export function sourceDeliveryOmissions(snapshotFiles, deliveredFiles) {
  return {
    sourceFiles: Object.keys(snapshotFiles).filter((name) => !Object.hasOwn(deliveredFiles, name)).length,
    additionalFiles: Object.keys(deliveredFiles).filter((name) => !Object.hasOwn(snapshotFiles, name)).length,
  };
}
// Provider reports retain reviewed, language-specific scope. The publication
// contract uses only complete/dynamic/not-applicable, so normalize explicitly
// and keep the precise original claim beside it. An unknown scope never earns
// a receipt merely because the provider produced cards or a few local links.
const scopedCapabilities = {
  "cmake.definition.literal-local": "dynamic",
  "cmake.explain.audited-command-subset": "complete",
  "vimscript.definition.local-highlight-groups": "dynamic",
  "vimscript.explain.audited-subset": "complete",
  "html.definition.local-id": "dynamic",
  "html.references.local-fragment-only": "dynamic",
  "html.explain.audited-subset": "complete",
  "css.definition.local-keyframes-custom-properties": "dynamic",
  "css.explain.audited-subset": "complete",
  "less.definition.none-in-historical-subset": "not-applicable",
  "less.references.runtime-selectors": "dynamic",
  "less.explain.audited-subset": "complete",
  "scss.definition.local-variables": "dynamic",
  "scss.references.dynamic-import-and-dom": "dynamic",
  "scss.explain.audited-public-substitute": "complete",
  "vue.definition.component-and-local-fields": "dynamic",
  "vue.references.simple-template-bindings-and-local-components": "dynamic",
  "vue.explain.audited-subset": "complete",
};

// Per-file clangd checkpoints are the durable resume boundary. A second,
// monolithic projection is only a warm-start optimisation; very large C++
// closures can exceed V8's maximum string length before ContentStore ever
// receives the bytes. Do not make a valid, fully checkpointed index fail at
// that optional cache layer.
export const MONOLITHIC_PROJECTION_RECORD_LIMIT = 100_000;
export function shouldPersistMonolithicProjection(output) {
  // Raw reader responses already live in authenticated, resumable CAS pages.
  // Serializing this optional projection must not decode or drop those pages.
  if (isDeferredRaw(output.readerFeatures?.raw)) return false;
  return (
    Object.keys(output.files ?? {}).length +
      (output.symbols?.length ?? 0) +
      (output.occurrences?.length ?? 0) +
      (output.hovers?.length ?? 0) <=
    MONOLITHIC_PROJECTION_RECORD_LIMIT
  );
}

export async function persistMonolithicProjection(
  cache,
  projectionFile,
  projectionKey,
  snapshot,
  output,
  id,
) {
  if (!shouldPersistMonolithicProjection(output)) {
    console.error(
      `[clangd:${id}] monolithic projection cache skipped; file checkpoints retain the complete resumable result`,
    );
    return;
  }
  try {
    const digest = await new ContentStore(cache).put(encodeInputRecord(output));
    await atomicWrite(
      projectionFile,
      JSON.stringify({
        key: projectionKey,
        snapshot: snapshot.digest,
        digest,
        recordEncoding: PROJECTION_RECORD_ENCODING,
      }),
    );
  } catch (error) {
    if (!(error instanceof RangeError) || !/Invalid string length/u.test(error.message)) throw error;
    console.error(
      `[clangd:${id}] monolithic projection cache exceeded the runtime string limit; file checkpoints retain the complete resumable result`,
    );
  }
}

export function normalizeCapabilities(backend, raw, scope) {
  const actions = {};
  let scoped = false;
  for (const [action, state] of Object.entries(raw)) {
    if (!SYMBOL_ACTIONS.includes(action) || typeof state !== "string")
      throw Error(`${backend}: invalid semantic capability ${action}`);
    if (["complete", "dynamic", "not-applicable"].includes(state)) actions[action] = state;
    else {
      const normalized = scopedCapabilities[`${backend}.${action}.${state}`];
      if (!normalized) throw Error(`${backend}: unaudited semantic capability ${action}=${state}`);
      actions[action] = normalized;
      scoped = true;
    }
  }
  const details = scoped ? { ...raw } : {};
  // A document-scoped server answers real queries, but does not promise all
  // project-wide relations. Preserve that boundary in the production contract;
  // otherwise a successful native receipt is rejected by its own consumer.
  if (scope) {
    if (
      scope.policy !== "document-semantic-scope/1" ||
      !/^[a-f0-9]{64}$/u.test(scope.identity ?? "") ||
      !Array.isArray(scope.files) ||
      !Array.isArray(scope.boundaries)
    )
      throw Error(`${backend}: invalid document semantic scope`);
    for (const [action, state] of Object.entries(actions))
      if (state === "dynamic" && !details[action])
        details[action] =
          `${backend}: compiler-proven document-semantic-scope/1 ${scope.identity}; ` +
          "only collected positions and frozen targets; excluded contexts and external targets are not covered";
  }
  return { actions, ...(Object.keys(details).length ? { details } : {}) };
}

export function mergeCapabilityDetails(previous = {}, next = {}) {
  const result = { ...previous };
  for (const [action, detail] of Object.entries(next)) {
    if (typeof detail !== "string" || !detail.trim()) throw Error("invalid semantic capability detail");
    result[action] = [...new Set([...(result[action]?.split("\n") ?? []), detail])].sort().join("\n");
  }
  return result;
}

/** A target-dependent Go binding cannot be published as an unqualified candidate. */
export function auditGoRoleTargets(seen, occurrences) {
  for (const item of occurrences) {
    if (!item.symbol) continue;
    const key = canonical([item.file, item.start, item.end, item.role]);
    const prior = seen.get(key);
    if (prior && prior !== item.symbol)
      throw Error(
        `Go source role has different build-target definitions at ${item.file}:${item.start}; variant-scoped navigation is required`,
      );
    seen.set(key, item.symbol);
  }
}

/** Capability completeness, as distinguished from whether the compiled subset covers every
 * expected file. A provider can prove every expected file and still only make partial claims
 * (dynamic definition/reference lookup), and a complete claim over a partial subset is likewise
 * not complete coverage — the two are separate questions, so callers that report a status ask
 * this rather than collapsing it into the boolean below. */
export function semanticCoverageStatus(actions, compiled) {
  const capabilityComplete =
    (actions.definition === "complete" && actions.references === "complete") ||
    actions.explain === "complete";
  return capabilityComplete && compiled ? "complete" : "partial";
}

/** Parsing every file does not make partial definition/reference claims complete. */
export function hasCompleteSemanticCoverage(actions, expected, compiled) {
  return (
    semanticCoverageStatus(
      actions,
      expected.every((name) => compiled?.has(name)),
    ) === "complete"
  );
}
