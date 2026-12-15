/** Corpus acceptance is separate from a source-only receipt's integrity check.
 * No checkout, compiler, language server, network, or display refresh is run. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readSymbolLock, classifySource } from "../symbols-projects.mjs";
import { projectRequestKey, bindingProjects, projectUsesIndex } from "../symbols-contract.mjs";
import { loadPrebuiltProject } from "../reader/symbols-consumer.mjs";
import { NavigationGraph, NAV_VARIANT_ABI } from "../symbols-graph.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { semanticProviderLanguage } from "../providers/symbols-language.mjs";

export const READER_LANGUAGES = [
  "c",
  "c/c++",
  "cpp",
  "go",
  "javascript",
  "typescript",
  "vue",
  "python",
  "rust",
];

/** Framework resources are the active docs-owned examples. The old prefix
 * remains meaningful only in already frozen historical release records. */
export const isSemanticExamplePage = (page) =>
  page.startsWith("playground/framework/") || page.startsWith("test/semantic/");

export function assessCoverage(language, coverage, required = READER_LANGUAGES, positionHoverFiles = 0) {
  language = semanticProviderLanguage(language);
  if (!required.some((value) => semanticProviderLanguage(value) === language)) return "out-of-scope";
  if (!coverage || coverage.status === "source-only") return "missing-semantic-provider";
  const actions = coverage.actions ?? {};
  if (
    !["complete", "dynamic"].includes(actions.definition) ||
    !["complete", "dynamic"].includes(actions.references)
  )
    return "missing-navigation-capability";
  // Explanatory cards or compiler symbol traversal are not position hover.
  if (!["complete", "dynamic"].includes(actions.hover))
    return positionHoverFiles > 0 ? "missing-position-hover-capability-metadata" : "missing-position-hover";
  if (!positionHoverFiles) return "missing-position-hover";
  if (actions.hover === "dynamic") return "partial-requires-scope-audit";
  return coverage.status === "complete" ? "ready-for-browser-acceptance" : "partial-requires-scope-audit";
}

/** Stable samples from EVERY project/language/context, not the first C++ fence.
 * Include extremes and pseudorandom middle files; never depend on cache warmth. */
export function stratifiedSamples(rows, { minimum = 3, maximum = 10 } = {}) {
  if (!Number.isInteger(minimum) || !Number.isInteger(maximum) || minimum < 1 || maximum < minimum)
    throw Error("invalid acceptance sample bounds");
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.project, row.language, row.variant ?? ""]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([key, items]) => {
      const unique = [...new Map(items.map((item) => [item.file, item])).values()].sort((a, b) =>
        a.file.localeCompare(b.file),
      );
      const count = Math.min(unique.length, maximum, Math.max(minimum, Math.ceil(Math.sqrt(unique.length))));
      const ranked = unique
        .slice(1, -1)
        .sort((a, b) => digest(key + a.file).localeCompare(digest(key + b.file)));
      return [...new Set([unique[0], unique.at(-1), ...ranked])].filter(Boolean).slice(0, count);
    });
}

async function tableEntries(graph, ref, output = [], seen = new Set()) {
  if (seen.has(ref.hash)) throw Error("cyclic or repeated file-table route");
  seen.add(ref.hash);
  const node = await graph.read(ref);
  if (node.kind !== "table") throw Error("expected file table");
  if (node.entries) output.push(...node.entries);
  else for (const child of Object.values(node.children)) await tableEntries(graph, child, output, seen);
  if (output.length > 100000) throw Error("acceptance file-table budget exceeded");
  return output;
}

export async function auditSymbolAcceptance({
  root,
  cache = cachePath(root, "symbols"),
  required = READER_LANGUAGES,
}) {
  const lock = await readSymbolLock(root);
  const graph = new NavigationGraph(cache);
  const projects = [],
    candidates = [];
  const bindings = new Map();
  for (const [collection, binding] of Object.entries(lock.collections))
    for (const [document, entry] of Object.entries(binding.documents))
      for (const id of bindingProjects(entry)) {
        if (!bindings.has(id)) bindings.set(id, []);
        bindings.get(id).push({ collection, document });
      }
  for (const [id, project] of Object.entries(lock.projects)) {
    if (!projectUsesIndex(project)) continue;
    const request = projectRequestKey(id, project);
    const row = {
      project: id,
      kind: project.kind ?? "git",
      request,
      documents: bindings.get(id) ?? [],
      backends: [
        ...new Set(
          [...(project.configuration.providers ?? []), ...(project.configuration.partialProviders ?? [])]
            .map((provider) => provider.backend)
            .concat(project.configuration.clangd ? ["clangd"] : []),
        ),
      ],
      languages: {},
      productionReadable: false,
    };
    let loaded;
    try {
      loaded = await loadPrebuiltProject(cache, id, project, { full: false, display: false });
      row.productionReadable = true;
    } catch (error) {
      row.error = error.message;
      // Preserve coverage evidence even when the receipt violates the reader
      // contract. This is diagnostic only, never a successful production load.
      try {
        const receipt = JSON.parse(await readFile(path.join(cache, "receipts", request + ".json"), "utf8"));
        loaded = await graph.root(project.index ?? receipt.index);
      } catch {
        /* Explicit missing/corrupt status stays in the report. */
      }
    }
    if (loaded) {
      row.index = loaded.ref;
      row.abi = loaded.value.abi;
      for (const [language, coverage] of Object.entries(loaded.value.coverage))
        row.languages[language] = { ...coverage, acceptance: assessCoverage(language, coverage, required) };
      const contexts =
        loaded.value.abi === NAV_VARIANT_ABI
          ? await Promise.all(
              Object.entries(loaded.value.variants).map(async ([variant, ref]) => ({
                variant,
                ref,
                value: await graph.read(ref),
              })),
            )
          : [{ ref: loaded.ref, value: loaded.value }];
      for (const context of contexts)
        for (const [file, ref] of await tableEntries(graph, context.value.files)) {
          const language = classifySource(file).language ?? "source";
          if (!required.includes(language)) continue;
          const metadata = await graph.read(ref);
          candidates.push({
            project: id,
            language,
            file,
            index: context.ref,
            ...(context.variant ? { variant: context.variant } : {}),
            sourceHash: metadata.hash,
            bytes: metadata.bytes,
            scope: metadata.semanticScope ?? null,
            positionHover: Boolean(metadata.hovers),
            productionReadable: row.productionReadable,
            acceptance: row.languages[language]?.acceptance ?? "missing-semantic-provider",
          });
        }
      for (const [language, coverage] of Object.entries(row.languages)) {
        const files = candidates.filter((file) => file.project === id && file.language === language);
        coverage.hoverDelivery = {
          files: files.length,
          withTable: files.filter((file) => file.positionHover).length,
        };
        coverage.acceptance = assessCoverage(language, coverage, required, coverage.hoverDelivery.withTable);
        for (const file of files) file.acceptance = coverage.acceptance;
      }
    }
    projects.push(row);
  }
  const gaps = projects.flatMap((project) => [
    ...(!project.productionReadable
      ? [{ project: project.project, reason: "production-reader-rejected", error: project.error }]
      : []),
    ...Object.entries(project.languages)
      .filter(([, coverage]) => coverage.acceptance.startsWith("missing-"))
      .map(([language, coverage]) => ({
        project: project.project,
        language,
        reason: coverage.acceptance,
        files: coverage.files,
        hoverDelivery: coverage.hoverDelivery,
      })),
  ]);
  return {
    version: 1,
    kind: "static-symbol-corpus-acceptance",
    generatedAt: new Date().toISOString(),
    root,
    requiredLanguages: required,
    status: gaps.length ? "failed" : "requires-browser-acceptance",
    boundary:
      "Local locked indexes only; no claim of PRE, raw-response parity, browser interaction, or offline acceptance",
    totals: {
      projects: projects.length,
      productionReadable: projects.filter((p) => p.productionReadable).length,
      candidateFiles: candidates.length,
      gaps: gaps.length,
    },
    projects,
    gaps,
    samples: stratifiedSamples(candidates),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let root = process.cwd(),
    output;
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i],
      value = process.argv[i + 1];
    if (!value || value.startsWith("--")) throw Error(`missing value for ${key}`);
    if (key === "--root") root = path.resolve(value);
    else if (key === "--output") output = path.resolve(value);
    else throw Error(`unknown argument: ${key}`);
  }
  const report = await auditSymbolAcceptance({ root });
  if (output) await atomicWrite(output, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({ status: report.status, ...report.totals, gaps: report.gaps, output }, null, 2),
  );
  if (report.status === "failed") process.exitCode = 1;
}
