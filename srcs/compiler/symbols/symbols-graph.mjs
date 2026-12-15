/** Immutable navigation DAG. Logical symbol/file edges are IDs, not cyclic CAS pointers. */
import { canonical, digest } from "../storage/content-identity.mjs";
import { NavigationTableGraph } from "../navigation/records/navigation-table-graph.mjs";
import { assembleNavigationSymbols } from "../navigation/navigation-symbol-assembly.mjs";
import { assembleNavigationFiles } from "../navigation/navigation-source-assembly.mjs";
export {
  SOURCE_WINDOW,
  OCCURRENCE_WINDOW,
  partitionOccurrences,
} from "../navigation/navigation-source-assembly.mjs";
import { hash, relativePath } from "./symbols-contract.mjs";
import { CODE_DISPLAY_KEY } from "../renderer/code/code-display.mjs";
import {
  navigationVariantCoverage,
  navigationIndependentCoverage,
} from "../navigation/navigation-variant-coverage.mjs";
import {
  INDEPENDENT_CONTEXT_CONTRACT,
  independentContextValidation,
} from "../navigation/navigation-context-contract.mjs";
import { withNavigationPartitions } from "../navigation/navigation-partition-memo.mjs";
import { withNavigationInput } from "../navigation/inputs/navigation-input-capture.mjs";
import { packKeyedBody } from "../navigation/navigation-keyed-body.mjs";
import {
  NAV_ABI,
  NAV_HOVER_ABI,
  NAV_SCOPE_ABI,
  NAV_FEATURE_ABI,
  NAV_LEGACY_HOVER_ABI,
  NAV_VARIANT_ABI,
  NAV_RELATIONS,
  NAV_LIMIT,
  validateRef,
  readerAttachmentRefs,
  navigationResourceRefs,
} from "../navigation/navigation-protocol.mjs";
export {
  NAV_ABI,
  NAV_HOVER_ABI,
  NAV_SCOPE_ABI,
  NAV_FEATURE_ABI,
  NAV_LEGACY_HOVER_ABI,
  NAV_VARIANT_ABI,
  NAV_RELATIONS,
  NAV_LIMIT,
  validateRef,
  readerAttachmentRefs,
  navigationResourceRefs,
};
export const NAV_PACK_VERSION = 2;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export class NavigationGraph extends NavigationTableGraph {
  /** Keep platform-specific symbol relations in independent immutable roots. */
  async variantIndex(roots, { coverage, availability, independent } = {}) {
    const names = Object.keys(roots).sort();
    if (names.length < 2 || names.some((name) => !/^[a-z][a-z0-9-]*$/.test(name)))
      throw Error("variant navigation needs at least two named targets");
    const values = await Promise.all(
      names.map(async (name) => {
        const ref = validateRef(roots[name]);
        const value = await this.read(ref);
        if (
          value.kind !== "index" ||
          ![NAV_ABI, NAV_LEGACY_HOVER_ABI, NAV_HOVER_ABI, NAV_SCOPE_ABI, NAV_FEATURE_ABI].includes(value.abi)
        )
          throw Error(`${name}: incompatible variant navigation root`);
        return [name, ref, value];
      }),
    );
    const first = values[0][2];
    if (independent) {
      hash(independent.request, "independent wrapper request");
      if (
        !names.includes("base") ||
        !availability ||
        canonical(Object.keys(independent.requests ?? {}).sort()) !== canonical(names)
      )
        throw Error("independent wrapper requires exact requests and native file availability");
      for (const [name, , value] of values)
        if (hash(independent.requests[name]) !== value.request || !value.validation)
          throw Error(`${name}: independent collection request or evidence mismatch`);
    }
    for (const [name, , value] of values.slice(1))
      if (
        value.project !== first.project ||
        (!independent && value.request !== first.request) ||
        value.snapshot !== first.snapshot ||
        value.inventory !== first.inventory ||
        (!independent && coverage === undefined && canonical(value.coverage) !== canonical(first.coverage))
      ) {
        const difference = Object.fromEntries(
          ["project", "request", "snapshot", "inventory", "coverage"]
            .filter((key) => canonical(value[key]) !== canonical(first[key]))
            .map((key) => [key, { baseline: first[key], variant: value[key] }]),
        );
        throw Object.assign(
          Error(
            `${name}: incompatible historical navigation variant (${Object.keys(difference).join(", ")})`,
          ),
          { variantDifference: difference },
        );
      }
    const files = new Map();
    if (!independent && coverage !== undefined) {
      const expected = navigationVariantCoverage(
        Object.fromEntries(values.map(([name, , value]) => [name, value.coverage])),
        availability === undefined ? {} : { go: Object.keys(availability).length },
      );
      if (canonical(coverage) !== canonical(expected))
        throw Error("variant coverage does not retain every native context and its capability limits");
    }
    const members = new Map();
    for (const [name, , value] of values) {
      // The full table is traversed only while producing the one-time wrapper,
      // never during a click in the reader.
      const pending = [value.files];
      while (pending.length) {
        const table = await this.read(pending.pop());
        if (table.kind !== "table") throw Error(`${name}: invalid variant file table`);
        if (table.entries) {
          for (const [filename, ref] of table.entries) {
            const prior = files.get(filename);
            if (prior) {
              const [before, after] = await Promise.all([this.read(prior), this.read(ref)]);
              if (before.hash !== after.hash || before.bytes !== after.bytes)
                throw Error(`${filename}: source bytes differ across variants`);
            } else files.set(filename, ref);
            if (!members.has(filename)) members.set(filename, new Set());
            members.get(filename).add(name);
          }
        } else pending.push(...Object.values(table.children));
      }
    }
    const fileTable = await this.table(files, { resources: true });
    if (availability !== undefined) {
      if (!availability || typeof availability !== "object" || Array.isArray(availability))
        throw Error("invalid navigation file variant availability");
      for (const [filename, allowed] of Object.entries(availability)) {
        const present = members.get(filename);
        if (
          !present ||
          !Array.isArray(allowed) ||
          !allowed.length ||
          new Set(allowed).size !== allowed.length ||
          allowed.some((name) => !present.has(name))
        )
          throw Error(`${filename}: invalid navigation file variant availability`);
        members.set(filename, new Set(allowed));
      }
    }
    const limited = [...members]
      .filter(([, choices]) => choices.size !== names.length)
      .map(([filename, choices]) => [filename, [...choices].sort()]);
    const fileVariants = limited.length ? await this.table(limited) : undefined;
    const variants = Object.fromEntries(values.map(([name, ref]) => [name, ref]));
    const providerLanguages = independent
      ? [...new Set(values.flatMap(([, , value]) => Object.keys(value.providers)))].sort()
      : Object.keys(first.providers).sort();
    if (
      !independent &&
      values.some(
        ([, , value]) => canonical(Object.keys(value.providers).sort()) !== canonical(providerLanguages),
      )
    )
      throw Error("navigation variants have different semantic languages");
    const providers = Object.fromEntries(
      providerLanguages.map((language) => [
        language,
        digest(
          canonical(
            Object.fromEntries(
              values
                .filter(([, , value]) => value.providers[language])
                .map(([name, , value]) => [name, value.providers[language]]),
            ),
          ),
        ),
      ]),
    );
    if (independent) {
      const fileCounts = {};
      for (const ref of files.values()) {
        const file = await this.read(ref);
        if (file.language) fileCounts[file.language] = (fileCounts[file.language] ?? 0) + 1;
      }
      const expected = navigationIndependentCoverage(
        Object.fromEntries(values.map(([name, , value]) => [name, value.coverage])),
        fileCounts,
      );
      if (coverage && canonical(coverage) !== canonical(expected))
        throw Error("independent coverage does not retain every native context");
      coverage = expected;
    }
    const validation = values.every(([, , value]) => value.validation)
      ? {
          ...first.validation,
          ...(independent
            ? {
                request: independent.request,
                contexts: Object.fromEntries(
                  values.map(([name, ref, value]) => [name, { request: value.request, index: ref.hash }]),
                ),
              }
            : {}),
          evidence: values.flatMap(([name, , value]) =>
            value.validation.evidence.map((item) =>
              independent ? { ...item, variant: name, request: value.request } : item,
            ),
          ),
        }
      : undefined;
    const contextFields = independent
      ? { contextContract: INDEPENDENT_CONTEXT_CONTRACT, contextRequests: independent.requests }
      : {};
    if (independent)
      independentContextValidation({ abi: NAV_VARIANT_ABI, variants, validation, ...contextFields });
    return this.put(
      "index",
      {
        abi: NAV_VARIANT_ABI,
        packVersion: NAV_PACK_VERSION,
        displayKey: CODE_DISPLAY_KEY,
        project: first.project,
        request: independent?.request ?? first.request,
        snapshot: first.snapshot,
        ...(validation ? { validation } : {}),
        ...contextFields,
        inventory: first.inventory,
        coverage: coverage ?? first.coverage,
        providers,
        referenceScope: first.referenceScope,
        ...(first.replacements ? { replacements: first.replacements } : {}),
        files: fileTable,
        ...(fileVariants ? { fileVariants } : {}),
        variants,
      },
      [fileTable, ...(fileVariants ? [fileVariants] : []), ...Object.values(variants)],
    );
  }
}

/** All facts originate in a semantic provider; strings never resolve symbols here. */
export async function packNavigation(graph, options) {
  if (options.partitionCache === false)
    return attachNavigationBody(graph, options, await packNavigationCore(graph, options, null));
  const started = performance.now();
  // Include actual normalized facts and source text. A stale caller-supplied
  // source hash cannot select an old successful assembly. Operational callbacks
  // and unrelated options do not change immutable output bytes.
  const {
    project,
    request,
    snapshot,
    inventory,
    coverage,
    files,
    occurrences,
    hovers,
    symbols,
    guides = [],
    providers,
    replacements,
    validation,
  } = options;
  const inputs = structuredClone({
    project,
    request,
    snapshot,
    inventory,
    coverage,
    files,
    occurrences,
    hovers,
    symbols,
    guides,
    providers,
    replacements,
    validation,
  });
  const {
    files: sourceFiles,
    occurrences: positions,
    hovers: positionHovers,
    symbols: semanticSymbols,
    guides: semanticGuides,
    ...attachment
  } = inputs;
  const facts = {
    files: sourceFiles,
    occurrences: positions,
    hovers: positionHovers,
    symbols: semanticSymbols,
    guides: semanticGuides,
  };
  const bodyIdentity = digest(canonical(facts));
  const inputIdentity = digest(canonical({ body: bodyIdentity, attachment }));
  const captureMs = performance.now() - started;
  (graph.counters.baseStages ??= []).push({ stage: "input-capture", ms: captureMs });
  options.onStage?.({ stage: "input-capture", ms: captureMs });
  const result = await packPreparedNavigation(graph, {
    inputIdentity,
    bodyIdentity,
    attachment,
    loadFacts: async () => facts,
    shape: {
      scoped: Object.values(sourceFiles).some((file) => Boolean(file.semanticScope)),
      hoverEnabled: Boolean(positionHovers),
    },
    progressFiles: () => Object.keys(sourceFiles).sort(compare),
    onProgress: options.onProgress,
    onStage: options.onStage,
  });
  graph.counters.baseAssemblyMs = (graph.counters.baseAssemblyMs ?? 0) + (performance.now() - started);
  return result;
}

/** Explicit immutable producer path. A plain object/hash cannot select it. */
export async function packNavigationCapture(graph, options) {
  if (["files", "symbols", "occurrences", "hovers", "guides"].some((key) => Object.hasOwn(options, key)))
    throw Error("captured navigation cannot also receive mutable facts");
  const started = performance.now();
  const { project, request, snapshot, inventory, coverage, providers, replacements, validation } = options;
  const attachment = structuredClone({
    project,
    request,
    snapshot,
    inventory,
    coverage,
    providers,
    replacements,
    validation,
  });
  return withNavigationInput(graph.store.root, options.capture, async (input) => {
    const inputIdentity = digest(canonical({ body: input.identity, attachment }));
    const result = await packPreparedNavigation(graph, {
      inputIdentity,
      bodyIdentity: input.identity,
      attachment,
      shape: { scoped: input.manifest.scoped, hoverEnabled: input.manifest.hoverState === "array" },
      loadFacts: input.load,
      assembleBody: (partitions) => packCapturedBody(graph, input, partitions, options),
      progressFiles: null,
      onProgress: options.onProgress,
      onStage: options.onStage,
    });
    addInputWork(graph, input.work);
    graph.counters.baseAssemblyMs = (graph.counters.baseAssemblyMs ?? 0) + (performance.now() - started);
    return result;
  });
}

function addInputWork(graph, work) {
  for (const key of ["inputManifestReads", "inputPagesRead", "inputBytesRead"])
    graph.counters[key] = (graph.counters[key] ?? 0) + (work[key] ?? 0);
}
function bodyFromTable(table) {
  if (
    table.kind !== "table" ||
    table.resources !== true ||
    !Array.isArray(table.entries) ||
    canonical(table.entries.map(([name]) => name)) !== canonical(["files", "guides", "symbols"])
  )
    throw Error("invalid completed navigation body");
  const body = Object.fromEntries(table.entries);
  for (const ref of Object.values(body)) validateRef(ref);
  return body;
}
async function packCapturedBody(graph, input, partitions, options) {
  const { onProgress, onStage } = options;
  if (!input.sourceExtension) {
    const keyed = await input.keyed();
    if (keyed)
      return packKeyedBody({
        graph,
        input,
        keyed,
        partitions,
        family: options.project,
        normalize: (facts) => packNavigationCore(graph, { ...facts, onProgress, onStage }, partitions),
      });
    return packNavigationCore(graph, { ...(await input.load()), onProgress, onStage }, partitions);
  }
  const { base, added } = input.sourceExtension;
  const body = await withNavigationInput(graph.store.root, base, async (previous) => {
    const ref = await partitions.partition("complete-body", { normalized: previous.identity }, async () =>
      graph.table(Object.entries(await packCapturedBody(graph, previous, partitions, options)), {
        resources: true,
      }),
    );
    addInputWork(graph, previous.work);
    return bodyFromTable(await graph.read(ref));
  });
  const delta = await withNavigationInput(graph.store.root, added, async (addition) => {
    const facts = await addition.load();
    // All files in one index expose the same hover-table convention. Source-only
    // files have empty tables when the authenticated semantic base uses hover.
    if (input.manifest.hoverState === "array") facts.hovers = [];
    const result = await packNavigationCore(graph, { ...facts, onProgress, onStage }, partitions);
    addInputWork(graph, addition.work);
    return result;
  });
  const changes = [],
    pending = [delta.files];
  while (pending.length) {
    const table = await graph.read(pending.pop());
    if (table.kind !== "table") throw Error("invalid extension file table");
    if (table.entries) for (const [key, value] of table.entries) changes.push({ op: "set", key, value });
    else pending.push(...Object.values(table.children));
  }
  graph.counters.sourceExtensionFiles = (graph.counters.sourceExtensionFiles ?? 0) + changes.length;
  return { ...body, files: await graph.updateTable(body.files, changes, { resources: true }) };
}

async function packPreparedNavigation(
  graph,
  {
    inputIdentity,
    bodyIdentity,
    attachment,
    loadFacts,
    assembleBody,
    shape,
    progressFiles,
    onProgress,
    onStage,
  },
) {
  const result = await withNavigationPartitions(
    graph,
    async (partitions) => {
      let bodyComputed = false;
      const ref = await partitions.partition("complete-base", { normalized: inputIdentity }, async () => {
        // Facts, not a project alias/request/index root, identify this body.
        // Use an ordinary typed resource table as the private body manifest;
        // never manufacture a publishable index with a synthetic context ID.
        const bodyRef = await partitions.partition(
          "complete-body",
          { normalized: bodyIdentity },
          async () => {
            bodyComputed = true;
            const body = assembleBody
              ? await assembleBody(partitions)
              : await packNavigationCore(graph, { ...(await loadFacts()), onProgress, onStage }, partitions);
            return graph.table(Object.entries(body), { resources: true });
          },
        );
        const body = bodyFromTable(await graph.read(bodyRef));
        return attachNavigationBody(graph, attachment, body, shape);
      });
      if (!bodyComputed && onProgress && progressFiles) {
        const names = progressFiles();
        if (names.length)
          onProgress({ file: names.at(-1), completed: names.length, files: names.length, reused: true });
      }
      return ref;
    },
    { namespace: "base-navigation", entry: "srcs/compiler/symbols/symbols-graph.mjs" },
  );
  return result;
}

function attachNavigationBody(
  graph,
  inputs,
  body,
  shape = {
    scoped: Object.values(inputs.files).some((file) => file.semanticScope),
    hoverEnabled: Boolean(inputs.hovers),
  },
) {
  const { project, request, snapshot, inventory, coverage, providers, validation, replacements } = inputs;
  return graph.put(
    "index",
    {
      abi: shape.scoped ? NAV_SCOPE_ABI : shape.hoverEnabled ? NAV_HOVER_ABI : NAV_ABI,
      packVersion: NAV_PACK_VERSION,
      displayKey: CODE_DISPLAY_KEY,
      project,
      request,
      snapshot,
      inventory,
      coverage,
      providers,
      ...(validation ? { validation } : {}),
      ...(replacements?.length ? { replacements } : {}),
      referenceScope: "frozen-project",
      files: body.files,
      symbols: body.symbols,
      guides: body.guides,
    },
    [body.files, body.symbols, body.guides],
  );
}

async function packNavigationCore(
  graph,
  {
    files,
    occurrences,
    hovers,
    symbols,
    guides = [],
    selection,
    membership,
    onProgress = () => {},
    onStage = () => {},
  },
  partitions,
) {
  let stageStart = performance.now();
  const stage = (name, counts = {}) => {
    const end = performance.now(),
      row = { stage: name, ms: end - stageStart, ...counts };
    stageStart = end;
    (graph.counters.baseStages ??= []).push(row);
    onStage(row);
  };
  const sourceBytes = new Map(Object.entries(files).map(([name, file]) => [name, Buffer.from(file.text)]));
  const symbolNames = new Set(symbols.map((s) => s.id));
  if (symbolNames.size !== symbols.length) throw Error("duplicate semantic symbol identity");
  const guideNames = new Set(guides.map((g) => g.id));
  if (guideNames.size !== guides.length) throw Error("duplicate guide identity");
  for (const id of membership?.symbols ?? []) symbolNames.add(id);
  for (const id of membership?.guides ?? []) guideNames.add(id);
  for (const guide of guides) {
    if (
      typeof guide.id !== "string" ||
      !guide.id ||
      typeof guide.language !== "string" ||
      !guide.language ||
      typeof guide.titleZh !== "string" ||
      !guide.titleZh.trim() ||
      typeof guide.bodyZh !== "string" ||
      !guide.bodyZh.trim() ||
      !Array.isArray(guide.sources) ||
      !guide.sources.length ||
      guide.sources.some(
        (item) =>
          typeof item.title !== "string" ||
          !item.title.trim() ||
          typeof item.url !== "string" ||
          !/^https:\/\/[^\s]+$/.test(item.url),
      )
    )
      throw Error("guide requires a Chinese explanation and auditable HTTPS sources");
    if (guide.implementation) {
      const loc = guide.implementation;
      if (
        !sourceBytes.has(loc.file) ||
        !Number.isSafeInteger(loc.start) ||
        !Number.isSafeInteger(loc.end) ||
        loc.start < 0 ||
        loc.end < loc.start ||
        loc.end > sourceBytes.get(loc.file).length
      )
        throw Error("guide implementation is outside frozen source");
    }
  }
  const byFile = new Map(),
    derived = new Map(),
    symbolsById = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  // Captured relations are immutable. Only legacy occurrence-derived answers
  // need a private array to append to.
  const noLocations = [];
  const locationsFor = (id, action) => {
    const values = derived.get(id)?.[action] ?? symbolsById.get(id)[action] ?? noLocations;
    return Array.isArray(values) ? values : [...values];
  };
  for (const occurrence of occurrences) {
    const isGuide = Object.hasOwn(occurrence, "guide");
    if (
      !Object.hasOwn(files, occurrence.file) ||
      (isGuide
        ? !guideNames.has(occurrence.guide) || occurrence.symbol !== undefined
        : !symbolNames.has(occurrence.symbol))
    )
      throw Error("dangling semantic occurrence");
    const source = sourceBytes.get(occurrence.file),
      { start, end } = occurrence;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      end > source.length
    )
      throw Error("invalid semantic occurrence range");
    if ((source[start] & 0xc0) === 0x80 || (end < source.length && (source[end] & 0xc0) === 0x80))
      throw Error("semantic occurrence splits UTF-8");
    if (isGuide ? occurrence.role !== "guide" : !["definition", "reference"].includes(occurrence.role))
      throw Error("invalid semantic occurrence role");
    const records = byFile.get(occurrence.file) ?? [];
    records.push(occurrence);
    byFile.set(occurrence.file, records);
    const action = occurrence.role === "definition" ? "definitions" : "references";
    // An occurrence is a position lookup, not an additional service answer.
    // In particular, native `queried-empty` references must stay empty. Keep
    // the old occurrence-derived behavior only for legacy providers that do
    // not record an authoritative query state for this relation.
    if (
      !isGuide &&
      symbolsById.has(occurrence.symbol) &&
      !Object.hasOwn(symbolsById.get(occurrence.symbol).relationStatus ?? {}, action)
    ) {
      let extra = derived.get(occurrence.symbol);
      if (!extra) derived.set(occurrence.symbol, (extra = {}));
      extra[action] ??= [...locationsFor(occurrence.symbol, action)];
      extra[action].push({ file: occurrence.file, start, end });
    }
  }
  const hoverByFile = new Map();
  for (const hover of hovers ?? []) {
    const bytes = sourceBytes.get(hover.file);
    if (
      !bytes ||
      !Number.isSafeInteger(hover.start) ||
      !Number.isSafeInteger(hover.end) ||
      hover.start < 0 ||
      hover.end <= hover.start ||
      hover.end > bytes.length ||
      (hover.queryOffset !== undefined &&
        (!Number.isSafeInteger(hover.queryOffset) ||
          hover.queryOffset < 0 ||
          hover.queryOffset >= bytes.length ||
          (bytes[hover.queryOffset] & 0xc0) === 0x80)) ||
      (bytes[hover.start] & 0xc0) === 0x80 ||
      (hover.end < bytes.length && (bytes[hover.end] & 0xc0) === 0x80) ||
      !["result", "empty", "failed"].includes(hover.status) ||
      (hover.status === "result" && !hover.markdown?.trim())
    )
      throw Error("Invalid position hover");
    const records = hoverByFile.get(hover.file) ?? [];
    records.push(hover);
    hoverByFile.set(hover.file, records);
  }
  // Concurrent clangd replies arrive in a different order on each run.
  // Replay source order before computing file and hover identities. A reader
  // with an exact query still gets that answer. For range ties the field
  // at its own starting byte precedes a later operator on the same range.
  for (const [name, records] of hoverByFile) {
    if (
      ["c", "cpp", "c/c++"].includes(files[name]?.language) &&
      records.every((hover) => hover.queryOffset !== undefined)
    )
      records.sort((a, b) => a.queryOffset - b.queryOffset);
  }
  // Dependency sources are validated too, but only affected output files are
  // encoded. Selection is issued by the authenticated keyed planner below.
  for (const [name, file] of Object.entries(files)) {
    relativePath(name);
    if (digest(sourceBytes.get(name)) !== file.hash)
      throw Error(`source changed while producing navigation: ${name}`);
  }
  const orderedFiles = Object.entries(files)
    .filter(([name]) => !selection || selection.files.has(name))
    .sort(([a], [b]) => compare(a, b));
  stage("input-validation-and-position-index", {
    files: orderedFiles.length,
    symbols: symbols.length,
    occurrences: occurrences.length,
    hovers: hovers?.length ?? 0,
  });
  const fileTable = await assembleNavigationFiles(
    graph,
    { orderedFiles, sourceBytes, byFile, hovers, hoverByFile, stage, onProgress },
    partitions ? await partitions.sourceFiles() : null,
  );
  const symbolTable = await assembleNavigationSymbols(
    graph,
    { files, sourceBytes, symbols, symbolsById, locationsFor, selection, onProgress, stage },
    partitions ? await partitions.symbols() : null,
  );
  const guideEntries = [];
  for (const guide of [...guides].sort((a, b) => compare(a.id, b.id))) {
    const { id, ...card } = guide;
    // The card stores coordinates, not projected source text. Its source/range
    // admission above still runs for this capture, including on a proof hit.
    const encode = () => graph.put("guide", card);
    guideEntries.push([
      id,
      partitions
        ? await partitions.partition("guide-card", { normalized: digest(canonical(card)) }, encode)
        : await encode(),
    ]);
  }
  const guideTable = await graph.table(guideEntries, { resources: true, partitions });
  stage("global-tables");
  return { files: fileTable, symbols: symbolTable, guides: guideTable };
}
