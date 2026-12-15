/** Delivery of frozen bytes is independent of language-server collection.
 * Never manufacture semantic answers or change the request/diagnostic proof. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { digest } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/store.mjs";
import {
  NAV_VARIANT_ABI,
  NAV_SCOPE_ABI,
  packNavigation,
  readerAttachmentRefs,
} from "../../symbols/symbols-graph.mjs";
import { sourceLanguage, CODE_DISPLAY_KEY } from "../../renderer/code/code-display.mjs";
import { parseSourceMetadata, sourceMetadataPath } from "../../source/metadata/source-metadata.mjs";
import { isExternalHeader } from "../../../scripts/config/project-settings.mjs";
import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
import { ioConcurrency, mapPool } from "../../../scripts/config/hardware.mjs";
import { navigationLookupGraph } from "../navigation-lookup-graph.mjs";
import { safetyFailure } from "../../authoring/comments/gate-policy.mjs";
import { scanSourceCitations } from "../../source/bindings/source-citations.mjs";

async function entries(graph, ref) {
  const value = await graph.read(ref);
  if (value.kind !== "table") throw Error("source delivery requires a file table");
  return (
    value.entries ??
    (await mapPool(Object.values(value.children), ioConcurrency(), (child) => entries(graph, child))).flat()
  );
}

export async function documentSourceFiles(
  directory,
  documents,
  binding,
  metadataByDocument,
  {
    root,
    contextTargets,
    cardTargets,
    projects,
    citations,
    documentSources,
    readDocument = (file) => readFile(file, "utf8"),
  } = {},
) {
  const required = new Map();
  await mapPool(documents, ioConcurrency(documents.length), async (name) => {
    const selection = { required: new Map(), citations: new Map() },
      add = (table, project, source) => {
        if (!table.has(project)) table.set(project, new Set());
        table.get(project).add(source);
      };
    documentSources?.set(name, selection);
    let metadata;
    const projected = contextTargets?.has(name);
    if (projected) metadata = null;
    else if (metadataByDocument) metadata = metadataByDocument.get(name);
    else {
      let text;
      try {
        text = await readFile(sourceMetadataPath(path.join(directory, name)), "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      metadata = text === undefined ? null : parseSourceMetadata(text, { root });
    }
    const targets = projected
      ? contextTargets.get(name)
      : metadata &&
        Object.values(metadata.references)
          .filter((entry) => entry.kind === "context")
          .flatMap((entry) => entry.targets);
    for (const target of targets ?? []) {
      let source;
      try {
        source = resolveSymbolSource(binding.documents[name], target.source, target.lines);
      } catch (error) {
        if (safetyFailure(error)) throw error;
        continue;
      }
      if (projects && !projects.has(source.project)) continue;
      add(required, source.project, source.source);
      add(selection.required, source.project, source.source);
    }
    if ((!citations && !documentSources) || binding.documents[name].kind === "example") return;
    const recordCitation = (target) => {
      if (
        isExternalHeader(target.source) ||
        target.source.split("/").some((part) => !part || part === "." || part === "..")
      )
        return;
      let source;
      try {
        source = resolveSymbolSource(binding.documents[name], target.source, target.lines);
      } catch (error) {
        if (safetyFailure(error)) throw error;
        return;
      }
      if (projects && !projects.has(source.project)) return;
      if (citations) add(citations, source.project, source.source);
      add(selection.citations, source.project, source.source);
    };
    for (const target of cardTargets?.get(name) ??
      Object.values(metadata?.references ?? {})
        .filter((entry) => entry.kind === "card")
        .flatMap((entry) => entry.targets))
      recordCitation(target);
    const markdown = await readDocument(path.join(directory, name));
    for (const { source, first } of scanSourceCitations([markdown]))
      recordCitation({ source, lines: `L${first}` });
  });
  return required;
}

export async function deliverFrozenSources(cache, index, required, { citations = [] } = {}) {
  const graph = navigationLookupGraph(cache),
    value = index.value;
  const strict = new Set(required),
    requested = [...new Set([...strict, ...citations])].sort(),
    absent = (
      await mapPool(requested, ioConcurrency(), async (name) =>
        (await graph.lookup(value.files, name)) ? null : name,
      )
    ).filter(Boolean);
  let snapshot;
  if (absent.some((name) => !strict.has(name)) && value.abi !== NAV_VARIANT_ABI) {
    const encoded = await graph.store.get(value.snapshot);
    if (encoded) snapshot = JSON.parse(encoded);
  }
  // Literal citations keep their ordinary unavailable-source diagnostics.
  // Only files present in the same frozen snapshot can extend delivery;
  // Context headers retain their existing strict required-source contract.
  const missing = absent.filter((name) => strict.has(name) || snapshot?.files[name]);
  if (!missing.length) return index;
  if (value.abi === NAV_VARIANT_ABI)
    throw Error(`${value.project}: missing variant-qualified source delivery: ${missing.join(", ")}`);
  const session = new CompilerSession(cache);
  const result = await session.node(
    "navigation-source-delivery",
    1,
    {},
    [index.ref.hash, missing, CODE_DISPLAY_KEY],
    async () => {
      if (!snapshot) {
        const encoded = await graph.store.get(value.snapshot);
        if (!encoded) throw Error(`${value.project}: frozen snapshot is missing`);
        snapshot = JSON.parse(encoded);
      }
      const files = Object.create(null);
      await mapPool(missing, ioConcurrency(), async (name) => {
        const file = snapshot.files[name];
        if (!file) throw Error(`${value.project}: source is absent from frozen snapshot: ${name}`);
        const bytes = await graph.store.get(file.hash);
        if (!bytes || digest(bytes) !== file.hash || bytes.length !== file.bytes)
          throw Error(`${value.project}: corrupt frozen source: ${name}`);
        const text = bytes.toString("utf8");
        if (!Buffer.from(text).equals(bytes)) throw Error(`${value.project}: invalid UTF-8: ${name}`);
        const language = sourceLanguage(name);
        if (value.coverage[language]?.status === "complete")
          throw Error(`${value.project}: complete semantic coverage omitted ${name}; rebuild provider`);
        files[name] = {
          text,
          hash: file.hash,
          semanticScope: { status: "source-only", ranges: [], reason: "document-source-delivery" },
        };
      });
      const coverage = structuredClone(value.coverage),
        providers = { ...value.providers };
      for (const name of missing) {
        const language = sourceLanguage(name);
        if (!coverage[language]) {
          coverage[language] = {
            status: "source-only",
            files: 0,
            actions: { definition: "not-applicable", references: "not-applicable" },
          };
          providers[language] = digest("frozen-source-delivery/1:" + language);
        }
        coverage[language].files++;
      }
      const delta = await packNavigation(graph, {
        project: value.project,
        request: value.request,
        snapshot: value.snapshot,
        inventory: value.inventory,
        files,
        coverage,
        providers,
        occurrences: [],
        symbols: [],
      });
      const extra = await graph.read(delta);
      const table = await graph.table(
        [...(await entries(graph, value.files)), ...(await entries(graph, extra.files))],
        { resources: true },
      );
      const ref = await graph.put(
        "index",
        {
          ...value,
          abi: value.readerFeatures ? value.abi : NAV_SCOPE_ABI,
          files: table,
          coverage,
          providers,
        },
        [table, value.symbols, value.guides, ...readerAttachmentRefs(value)],
      );
      await graph.closure(delta);
      return { ref, delta };
    },
    {
      verify: (value) =>
        Boolean(
          value?.ref && value?.delta && typeof value.ref === "object" && typeof value.delta === "object",
        ),
      restore: async ({ ref, delta }) => {
        try {
          await graph.read(ref);
          await graph.closure(delta);
          return true;
        } catch {
          return false;
        }
      },
    },
  );
  return { ref: result.value.ref, value: await graph.read(result.value.ref) };
}
