import { inDiagnosticContext } from "../../execution/diagnostics.mjs";
import { taskDiagnostic } from "../../../platform/task-progress.mjs";
/** Attach proven byte mappings to existing source-context IR, before HTML generation. */
import path from "node:path";
import { NavigationCodecGraph as NavigationGraph } from "../../navigation/records/navigation-codec.mjs";
import { isExternalHeader } from "../../../scripts/config/project-settings.mjs";
import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
// Preserve the public source-mapping entry while sharing its pure implementation.
export { resolveSymbolSource };
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import { prepareSourceLines, mapExcerptLines } from "../../source/bindings/source-excerpt-mapping.mjs";
export { prepareSourceLines, mapExcerptLines };
const excerptMismatch =
  /^excerpt (?:code at display line \d+ (?:is not present|has no ordered source match|has ambiguous source positions)|has no verifiable source code lines)/u;
import { importClosure } from "../../storage/dependencies/module-closure.mjs";
import { fileURLToPath } from "node:url";
import { semanticProviderLanguage } from "./symbols-language.mjs";
import { unitTicket } from "../../article/units/unit-reference.mjs";
import { scanSourceCitations, sourceCitationMatches } from "../../source/bindings/source-citations.mjs";

let mappingVersion;
export function excerptMappingKey() {
  return (mappingVersion ??= importClosure([fileURLToPath(import.meta.url)]).then((files) =>
    keyOf(
      "excerpt-map/1",
      [...files].map(([name, bytes]) => [
        path.relative(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."), name),
        bytes ? digest(bytes) : null,
      ]),
    ),
  ));
}

export function remarkSymbols(options, { excerptKey } = {}) {
  // A renderer instance may serve multiple independent block tasks. Cached
  // sources/prepared lines are keyed by the full immutable index identity.
  const graph = new NavigationGraph(options.cache),
    loaded = new Map(),
    sourceCache = new Map(),
    capabilityCache = new Map(),
    session = new CompilerSession(options.cache);
  return async (tree, file) => {
    const outputs = {};
    async function frozenSource(index, name) {
      const key = `${index.ref.hash}:${name}`;
      if (sourceCache.has(key)) return sourceCache.get(key);
      const ref = await graph.lookup(index.value.files, name);
      // A document may cite a path that belongs to no frozen project, or to a file the
      // provider did not index. That is a coverage gap in the index, not an error in the
      // prose, so the caller degrades the citation to a diagnostic rather than failing.
      if (!ref) return null;
      const descriptor = await graph.read(ref);
      let bytes = await graph.store.get(descriptor.hash);
      if (!bytes) {
        const parts = [];
        for (let bucket = 0; ; bucket++) {
          const window = await graph.lookup(descriptor.windows, String(bucket));
          if (!window) break;
          parts.push((await graph.read(window)).text);
        }
        bytes = Buffer.from(parts.join(""));
        if (digest(bytes) !== descriptor.hash)
          throw Error(`frozen source windows are missing or corrupt: ${name}`);
      }
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      sourceCache.set(key, source);
      return source;
    }
    async function frozenWithoutPositions(ref) {
      if (!ref) return false;
      const descriptor = await graph.read(ref);
      if (descriptor.kind !== "file" || !descriptor.occurrences) return false;
      // Explicit position-query coverage may legitimately contain no symbol
      // occurrences (literal hovers, or successful empty navigation queries).
      // Symbol count cannot erase the independent hover collection domain.
      if (descriptor.hovers && ["full", "partial", "ranges"].includes(descriptor.semanticScope?.status))
        return false;
      const occurrences = await graph.read(descriptor.occurrences);
      return (
        occurrences.kind === "table" && Array.isArray(occurrences.entries) && occurrences.entries.length === 0
      );
    }
    async function fileCapabilities(index, source, language) {
      const key = `${index.ref.hash}:${source}:${language}`;
      if (capabilityCache.has(key)) return capabilityCache.get(key);
      const inspect = async (value) => {
        const fileRef = value.files ? await graph.lookup(value.files, source) : undefined;
        if (value.files && !fileRef) throw Error(`selected context has no frozen file: ${source}`);
        const positionless = await frozenWithoutPositions(fileRef);
        const languageCapability = value.coverage?.[language];
        return {
          ...(languageCapability ?? {}),
          ...(positionless
            ? {
                status: "source-only",
                actions: {},
                ...(languageCapability?.status !== "source-only" ? { reason: "file-not-indexed" } : {}),
              }
            : {}),
        };
      };
      let result;
      if (index.value.abi === "airi-navigation/5" && index.value.variants) {
        const available = index.value.fileVariants
          ? await graph.lookup(index.value.fileVariants, source)
          : undefined;
        const variants = available ?? Object.keys(index.value.variants).sort();
        const contexts = {};
        for (const variant of variants) {
          if (!Object.hasOwn(index.value.variants, variant)) throw Error(`invalid file context: ${variant}`);
          contexts[variant] = await inspect(await graph.read(index.value.variants[variant]));
        }
        const states = Object.values(contexts);
        // The wrapper's file table delivers bytes, not a choice of compilation
        // context. Inspect actual children: a Darwin file can be source-only in
        // the base and fully queried in its sole selectable Darwin child.
        const capability =
          states.length === 1
            ? states[0]
            : {
                status: states.every((item) => item.status === "source-only") ? "source-only" : "partial",
                actions: Object.fromEntries(
                  Object.keys(states[0]?.actions ?? {}).flatMap((action) => {
                    const values = states.map((item) => item.actions?.[action]);
                    if (!values.every((value) => ["complete", "dynamic"].includes(value))) return [];
                    return [[action, values.every((value) => value === "complete") ? "complete" : "dynamic"]];
                  }),
                ),
                ...(states.length && states.every((item) => item.reason === "file-not-indexed")
                  ? { reason: "file-not-indexed" }
                  : {}),
              };
        result = { capability, contexts, variants };
      } else result = { capability: await inspect(index.value) };
      capabilityCache.set(key, result);
      return result;
    }
    const stack = [tree];
    let contexts = 0;
    while (stack.length) {
      const node = stack.pop();
      if (node.type === "compiledUnitReference") contexts += unitTicket(node)?.inherited?.symbolContexts ?? 0;
      if (node.type === "sourceContext") {
        const properties = node.data.hProperties;
        const code = node.children.find((child) => child.type === "code");
        if (!code) throw Error("source context has no code block");
        // A file-only Context may still be waiting for its maintained binding.
        // Render the excerpt and its provenance status without inventing a range.
        if (!properties.dataRange) {
          properties.dataSourceStatus = "unverified";
          properties.dataSourceDiagnostic = "摘录缺少已核对的源码行范围";
          stack.push(...(node.children ?? []));
          continue;
        }
        // Different author excerpts may cite the same range. A failed proof
        // belongs to its code occurrence, not every occurrence of that range.
        if (
          options.unverified?.some(
            (item) =>
              item.source === properties.dataSource &&
              (item.range ?? "") === (properties.dataRange ?? "") &&
              item.markdownLine === code.position?.start.line,
          )
        ) {
          properties.dataSourceStatus = "unverified";
          properties.dataSourceDiagnostic = "来源尚未核对";
          // Provenance review and exact excerpt coordinates are independent.
          // A stale review marker must not disable navigation when the current
          // frozen source still proves every mapped code byte below.
        }
        const target = resolveSymbolSource(options.binding, properties.dataSource, properties.dataRange),
          index = options.projects[target.project];
        if (!index) {
          if (!options.unindexed?.includes(target.project)) properties.dataSourceStatus = "unverified";
          stack.push(...(node.children ?? []));
          continue;
        }
        const fileRef = index.value.files ? await graph.lookup(index.value.files, target.source) : undefined;
        if (index.value.files && !fileRef) {
          properties.dataSourceStatus = "unverified";
          properties.dataSourceDiagnostic = "冻结索引未覆盖该文件；来源尚未核对";
          stack.push(...(node.children ?? []));
          continue;
        }
        const language = semanticProviderLanguage(code.lang);
        // Coverage is per language, but a file frozen only as source (a jump target, or a
        // file excluded from the provider's seeds) has no semantic positions. Advertising the
        // language's actions there offers menu rows that can never resolve.
        const {
          capability,
          contexts: contextCapabilities,
          variants,
        } = await fileCapabilities(index, target.source, language);
        properties.dataSymbolsScope =
          capability?.actions?.definition === "complete" && capability?.actions?.references === "complete"
            ? "semantic"
            : capability?.status === "source-only"
              ? "source-only"
              : "partial";
        // Context menus are synchronous. Publish provider-level capabilities with the excerpt so
        // the first right-click never waits for a position query merely to decide which rows exist.
        properties.dataSymbolsCapabilities = JSON.stringify(capability?.actions ?? {});
        if (capability?.status === "source-only") {
          properties.dataSymbolsStatus = "not-integrated";
          properties.ariaDescription = "当前历史版本仅提供源码阅读与复制；此语言的静态语义尚未接入。";
          if (capability.reason === "file-not-indexed") {
            properties.dataSymbolsReason = "file-not-indexed";
            properties.ariaDescription = "当前历史版本仅提供源码阅读与复制；此文件未纳入静态语义索引。";
          }
        }
        if (contextCapabilities) {
          properties.dataSymbolsContexts = JSON.stringify(contextCapabilities);
          if (variants.length > 1) properties.dataSymbolsVariants = JSON.stringify(variants);
        }
        if (file.data.deferSymbolsToRegions) {
          const ticket = unitTicket(node);
          if (ticket) ticket.symbolContexts = 1;
          node.data.deferredSymbols = {
            code: code.value,
            language: code.lang,
            ...(code.meta == null ? {} : { meta: code.meta }),
            properties: { ...properties },
          };
          contexts++;
          stack.push(...(node.children ?? []));
          continue;
        }
        // Line mapping proves frozen bytes, not the whole semantic universe.
        // Keep the lightweight index attachment separate so unrelated index
        // changes do not re-parse/re-encode unchanged source excerpts.
        const sourceHash = fileRef ? (await graph.read(fileRef)).hash : undefined;
        if (typeof sourceHash !== "string" || !/^[a-f0-9]{64}$/u.test(sourceHash))
          throw Error(`frozen semantic index has no source identity: ${target.source}`);
        const version = excerptKey ?? (await excerptMappingKey());
        const validMapping = (value) =>
          Boolean(
            value?.ref &&
            typeof value.ref === "object" &&
            Array.isArray(value.sourceLines) &&
            value.outputs &&
            typeof value.outputs === "object" &&
            !Array.isArray(value.outputs) &&
            Object.values(value.outputs).every(
              (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash),
            ),
          );
        const restoreMapping = async (value) => {
          for (const hash of Object.values(value.outputs)) if (!(await graph.store.get(hash))) return false;
          return true;
        };
        let mapping;
        try {
          mapping = await inDiagnosticContext(
            { stage: "render", file: file.path, line: node.position?.start?.line },
            () =>
              session.node(
                "navigation-excerpt",
                3,
                { index: index.ref, source: target.source, range: properties.dataRange, language: code.lang },
                [version, digest(code.value), code.meta ?? "", sourceHash],
                async () => {
                  const mapped = await session.node(
                    "navigation-excerpt-lines",
                    2,
                    { sourceHash, range: properties.dataRange, language: code.lang, meta: code.meta ?? "" },
                    [version, digest(code.value)],
                    async () => {
                      const key = sourceHash + ":" + code.lang;
                      let prepared = loaded.get(key);
                      if (prepared === undefined) {
                        const frozen = await frozenSource(index, target.source);
                        if (frozen === null)
                          throw Error(`frozen semantic index does not contain ${target.source}`);
                        prepared = prepareSourceLines(frozen, code.lang);
                        loaded.set(key, prepared);
                      }
                      const packed = new NavigationGraph(options.cache);
                      const sourceLines = [];
                      const ref = await packed.table(
                        mapExcerptLines(
                          code.value,
                          null,
                          properties.dataRange,
                          code.lang,
                          prepared,
                          code.meta,
                          sourceLines,
                        ),
                      );
                      const artifacts = {};
                      for (const pending of packed.pending.values()) {
                        const item = await pending;
                        artifacts[`symbol-assets/${item.hash}.js`] = item.hash;
                      }
                      return { ref, outputs: artifacts, sourceLines };
                    },
                    {
                      verify: validMapping,
                      restore: restoreMapping,
                      onCache: (event) => options.onExcerptCache?.({ layer: "lines", ...event }),
                    },
                  );
                  const packed = new NavigationGraph(options.cache);
                  const lines = mapped.value.ref;
                  const ref = await packed.put("excerpt", { file: target.source, index: index.ref, lines }, [
                    index.ref,
                    lines,
                  ]);
                  const artifacts = { ...mapped.value.outputs };
                  for (const pending of packed.pending.values()) {
                    const ref = await pending;
                    artifacts[`symbol-assets/${ref.hash}.js`] = ref.hash;
                  }
                  return { ref, outputs: artifacts, sourceLines: mapped.value.sourceLines };
                },
                {
                  verify: validMapping,
                  restore: restoreMapping,
                  onCache: (event) => options.onExcerptCache?.({ layer: "attachment", ...event }),
                },
              ),
          );
        } catch (error) {
          // A misaligned excerpt only loses symbol navigation; the code block
          // still renders as authored. Report it and keep building.
          if (!excerptMismatch.test(error?.message ?? "")) throw error;
          const line = node.position?.start?.line;
          properties.dataSourceStatus = "unverified";
          properties.dataSourceDiagnostic = "摘录与冻结源码范围不一致；符号导航已停用";
          taskDiagnostic(`摘录与冻结源码不一致，已停用该代码块的符号导航：${file.path}:${line ?? "?"}`, {
            level: "warning",
            backend: "source-excerpt",
            code: "SOURCE_EXCERPT",
            details: {
              file: file.path,
              line,
              source: target.source,
              range: properties.dataRange,
              reason: error.message,
            },
          });
          stack.push(...(node.children ?? []));
          continue;
        }
        Object.assign(outputs, mapping.value.outputs);
        properties.dataSymbolsMap = canonical(mapping.value.ref);
        const labels = mapping.value.sourceLines;
        const first = labels[0],
          last = labels.at(-1);
        const range = first === last ? `L${first}` : `L${first}-L${last}`;
        const declaredSequence =
          range === properties.dataRange && labels.every((line, index) => line === first + index);
        if (!declaredSequence && labels.some((line) => line !== null))
          properties.dataSourceLineLabels = labels.map((line) => line ?? "–").join(",");
        contexts++;
      }
      stack.push(...(node.children ?? []));
    }
    if (file.data.citationPreparation) {
      const waitStarted = performance.now();
      const prepared = await file.data.citationPreparation;
      file.data.citationPreparationProfile = {
        frontendCitationWaitMs: performance.now() - waitStarted,
        frontendCitationWorkerMs: prepared.elapsedMs,
      };
      Object.assign(outputs, prepared.outputs);
      file.data.symbols = {
        outputs,
        contexts,
        citations: prepared.citations,
        citationMap: prepared.citationMap,
        citationDiagnostics: prepared.citationDiagnostics,
      };
      prepareSymbolCitationTraversal(file);
      return;
    }
    // Prose, diagram and code citations name frozen paths that may sit far from any
    // sourceContext block, and a document may carry both. Resolve those exact line
    // targets once here, independently of excerpt bindings; the reader will request
    // only the clicked source window.
    const citationMap = Object.create(null),
      citationOffsets = new Map(),
      citationDiagnostics = [];
    let citations = 0;
    if (options.binding.kind !== "example") {
      const records = file.data.sourceCitations ?? scanSourceCitations([String(file.value)]);
      for (const { literal, source: raw, first, intervals } of records) {
        if (isExternalHeader(raw)) {
          citationDiagnostics.push({
            citation: literal,
            reason: "external system header is outside the frozen project",
          });
          continue;
        }
        // A "../" literal is written relative to the citing file's source root, while frozen
        // paths are project-root-relative. The two coordinate systems cannot be reconciled
        // from the literal alone, and the path validator is right to refuse traversal.
        if (raw.split("/").some((part) => !part || part === "." || part === "..")) {
          citationDiagnostics.push({
            citation: literal,
            reason: "citation path is not project-root-relative",
          });
          continue;
        }
        let target;
        try {
          target = resolveSymbolSource(options.binding, raw, `L${first}`);
        } catch (error) {
          if (error.code !== "UNBOUND_SOURCE_PROJECT") throw error;
          // The scanner also sees literal examples in displayed code. They
          // cannot acquire a project by guessing or block the containing page.
          citationDiagnostics.push({ citation: literal, reason: error.message });
          continue;
        }
        const index = options.projects[target.project];
        if (!index) {
          if (!options.unindexed?.includes(target.project))
            citationDiagnostics.push({ citation: literal, reason: "来源尚未核对：缺少可用冻结索引" });
          continue;
        }
        const key = `${index.ref.hash}:${target.source}`;
        let offsets = citationOffsets.get(key);
        if (offsets === undefined) {
          const source = await frozenSource(index, target.source);
          if (source === null) {
            citationDiagnostics.push({
              citation: literal,
              reason: `frozen index has no source for ${target.source}`,
            });
            continue;
          }
          offsets = [0];
          for (const row of source.split("\n")) offsets.push(offsets.at(-1) + Buffer.byteLength(row) + 1);
          citationOffsets.set(key, offsets);
        }
        const ranges = intervals.map(([start, end]) => [Number(start), Number(end)]);
        if (
          ranges.some(
            ([start, end]) =>
              !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start,
          )
        ) {
          citationDiagnostics.push({
            citation: literal,
            reason: "citation range is not an ascending line range",
          });
          continue;
        }
        // The file was shortened after the prose was written; the named line no longer
        // exists, so there is nothing to jump to and no target to invent.
        if (ranges.some(([, end]) => end >= offsets.length)) {
          citationDiagnostics.push({
            citation: literal,
            reason: `citation exceeds the frozen file, which has ${offsets.length - 1} lines`,
          });
          continue;
        }
        const offset = offsets[ranges[0][0] - 1];
        const next = { index: index.ref, file: target.source, offset };
        if (citationMap[literal] && canonical(citationMap[literal]) !== canonical(next))
          throw Error(`ambiguous source citation: ${literal}`);
        citationMap[literal] = next;
        citations++;
      }
    }
    file.data.symbols = { outputs, contexts, citations, citationMap, citationDiagnostics };
    prepareSymbolCitationTraversal(file);
  };
}

/** Register the same visitor before generated Contexts become opaque. The
 * normal HAST pass still visits code/prose outside those already-processed slots. */
export function prepareSymbolCitationTraversal(file) {
  if (!Object.keys(file.data.symbols?.citationMap ?? {}).length) return;
  file.data.readerContextTransforms ??= [];
  if (!file.data.readerContextTransforms.includes(contextCitationTraversal))
    file.data.readerContextTransforms.push(contextCitationTraversal);
}
const contextCitationTraversal = (tree, file) => rehypeSymbolCitations()(tree, file);

/** Annotate only exact frozen citations; no document-wide browser scan or DOM expansion. */
export function rehypeSymbolCitations() {
  return (tree, file) => {
    const citations = file.data.symbols?.citationMap;
    if (!citations || !Object.keys(citations).length) return;
    function annotate(node, target) {
      node.properties ??= {};
      node.properties.className = [...(node.properties.className ?? []), "airi-symbol-citation"];
      node.properties.role = "link";
      node.properties.tabIndex = 0;
      node.properties.dataSymbolCitation = "1";
      node.properties.dataSymbolIndex = canonical(target.index);
      node.properties.dataSymbolFile = target.file;
      node.properties.dataSymbolOffset = String(target.offset);
    }
    function textOf(node) {
      if (node.type === "text") return node.value;
      return (node.children ?? []).map(textOf).join("");
    }
    function visit(node, blocked = false) {
      // ARIA descriptions remain plain text. Their visible detail rows own
      // citation interaction, including the rows copied into the popover.
      if (!node.children || blocked || node.properties?.className?.includes("dsl-detail-description")) return;
      // Inline code may already be split into syntax-highlight token spans.
      // Preserve those spans and attach the target to their common code node.
      if (node.tagName === "code" && node.properties?.className?.includes("semantic-inline-code")) {
        const target = citations[textOf(node)];
        if (target) {
          annotate(node, target);
          return;
        }
      }
      const children = [];
      for (const child of node.children) {
        if (child.type !== "text") {
          visit(child, ["a", "script", "style"].includes(child.tagName));
          children.push(child);
          continue;
        }
        let cursor = 0;
        for (const { index, literal } of sourceCitationMatches(child.value)) {
          const target = citations[literal];
          if (!target) continue;
          if (index > cursor) children.push({ type: "text", value: child.value.slice(cursor, index) });
          children.push({
            type: "element",
            tagName: "span",
            properties: {},
            children: [{ type: "text", value: literal }],
          });
          annotate(children.at(-1), target);
          cursor = index + literal.length;
        }
        if (!cursor) children.push(child);
        else if (cursor < child.value.length)
          children.push({ type: "text", value: child.value.slice(cursor) });
      }
      node.children = children;
    }
    visit(tree);
  };
}

export { rehypeSymbols } from "./symbols-line-identity.mjs";
