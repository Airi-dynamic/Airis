/** Inspect actual emitted HTML AND lazy body shards, using the browser's
 * authenticated navigation reader, never the newest unrelated cache receipt. */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile, readdir, realpath } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { parse, parseFragment } from "parse5";
import { unwrapPayload, wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { payloadPackReference } from "../../../src/shared/wire/payload-pack.mjs";
import { parseInlineJson } from "../../../src/shared/wire/inline-payload.mjs";
import { placeShardContent } from "../../../src/shared/wire/shard-placement.mjs";
import {
  createNavigationRecordReader,
  createNavigationRecordPackCache,
} from "../../navigation/records/navigation-record-reader.mjs";
import { navigationRecordRoots } from "../../navigation/records/navigation-record-markup.mjs";
import { readSymbolLock } from "../symbols-projects.mjs";
import { projectRequestKey } from "../symbols-contract.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { parseBuildOptions } from "../../execution/build-options.mjs";
import { documentBuildScope, selectedDocumentNames } from "../../document/document-build-scope.mjs";
import {
  assessCoverage,
  stratifiedSamples,
  READER_LANGUAGES,
  isSemanticExamplePage,
} from "./symbols-acceptance.mjs";
import { readAcceptancePolicy, applyAcceptancePolicy } from "./symbols-acceptance-policy.mjs";
import { NavigationGraph } from "../symbols-graph.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { refreshNavigationDisplay } from "../../navigation/recovery/navigation-display-refresh.mjs";
import { emittedDisplayRefresh } from "../../renderer/emitted-display-refresh.mjs";
import { deliverFrozenSources } from "../../navigation/inputs/navigation-source-delivery.mjs";
import { projectNavigationSourceSafety } from "../../navigation/inputs/navigation-source-safety.mjs";
import { loadSourceSafety } from "../../source/verification/source-safety.mjs";
import { assessSemanticRoot } from "../symbols-root-contract.mjs";
import { semanticProviderLanguage } from "../providers/symbols-language.mjs";
import { deliveredPositionFailures } from "../reader/delivered-position-failures.mjs";

async function tableNames(source, ref) {
  const node = await source.read(ref);
  if (node.kind !== "table") throw Error("expected navigation file table");
  if (node.entries) return node.entries.map(([name]) => name);
  return (await Promise.all(Object.values(node.children).map((child) => tableNames(source, child)))).flat();
}
// File names the emitted root carries beyond the replayed display refresh.
async function addedFiles(reader, emitted, graph, derived) {
  const known = new Set(await tableNames(graph, derived));
  return (await tableNames(reader, emitted)).filter((name) => !known.has(name)).sort();
}

const attrs = (node) => Object.fromEntries((node.attrs ?? []).map(({ name, value }) => [name, value]));
const text = (node) => (node.nodeName === "#text" ? node.value : (node.childNodes ?? []).map(text).join(""));

export function emittedBlocks(html, { fragment = false, shard = "" } = {}) {
  const blocks = [],
    shards = [],
    tree = fragment ? parseFragment(html) : parse(html);
  let symbolBase, symbolRecords;
  function visit(node, binding, owner) {
    const a = attrs(node);
    if (a["data-symbol-base"]) symbolBase = a["data-symbol-base"];
    if (a["data-symbol-records"])
      symbolRecords = navigationRecordRoots(parseInlineJson(a["data-symbol-records"], gunzipSync));
    if (Object.hasOwn(a, "data-shard"))
      shards.push({
        id: a.id,
        file: a["data-shard-file"],
        digest: a["data-shard-digest"],
        ...(a["data-shard-placement"] ? { placement: a["data-shard-placement"] } : {}),
      });
    if (a["data-symbols-map"]) binding = a["data-symbols-map"];
    if (a.id && !a.id.endsWith("-body")) owner = a.id;
    if (node.tagName === "pre" && a["data-code-artifact"]) {
      const artifact = JSON.parse(a["data-code-artifact"]);
      blocks.push({
        language: semanticProviderLanguage(a["data-language"] ?? artifact.language),
        declaredLanguage: a["data-language"] ?? artifact.language,
        artifact: artifact.hash,
        map: binding ? JSON.parse(binding) : null,
        owner: owner ?? shard,
        shard,
        text: text(node),
        sourceHash: artifact.sourceHash,
      });
    }
    for (const child of node.childNodes ?? []) visit(child, binding, owner);
  }
  visit(tree, null, undefined);
  return {
    blocks,
    shards,
    symbolBase,
    ...(symbolRecords ? { symbolRecords } : {}),
  };
}

function inside(base, relative) {
  const resolved = path.resolve(base, relative);
  return resolved === base || resolved.startsWith(base + path.sep);
}

export function assessDeliveredCoverage(language, coverage, contexts) {
  return assessCoverage(
    language,
    coverage,
    READER_LANGUAGES,
    contexts.length && contexts.every((context) => Boolean(context.metadata.hovers)) ? contexts.length : 0,
  );
}

export async function deliveredFileContexts(reader, index, file) {
  const selected = await reader.selected(index, undefined, file);
  const choices = selected.variants ?? [selected.variant];
  return Promise.all(
    choices.map(async (variant) => {
      const context = await reader.selected(index, variant, file);
      return {
        variant,
        index: context.index,
        metadata: await reader.file(context.index, file),
      };
    }),
  );
}

export async function assessDeliveredContexts(reader, language, contexts) {
  language = semanticProviderLanguage(language);
  return Promise.all(
    contexts.map(async (context) => {
      const value = await reader.read(context.index);
      return {
        variant: context.variant ?? "default",
        sourceHash: context.metadata.hash,
        scope: {
          policy: "reader-languages/1",
          language,
          required: READER_LANGUAGES.includes(language),
        },
        coverage: value.coverage?.[language],
        status: assessDeliveredCoverage(language, value.coverage?.[language], [context]),
      };
    }),
  );
}

export function emittedDocumentScope(receipt) {
  if (receipt.documentScope === undefined && !receipt.argv?.includes("--document")) return null;
  if (!Array.isArray(receipt.argv)) throw Error("document artifact omitted its explicit command selection");
  const scope = documentBuildScope(parseBuildOptions(receipt.argv));
  if (
    !scope ||
    !["locked", "configured"].includes(receipt.semanticAdmission) ||
    keyOf(scope) !== keyOf(receipt.documentScope)
  )
    throw Error("document artifact scope differs from its locked build command");
  return scope;
}
export async function emittedAcceptanceInputs(root, dist, requireSnapshot = false, sealedBuild) {
  let receipt;
  try {
    receipt = sealedBuild
      ? JSON.parse(sealedBuild.bytes)
      : JSON.parse(await readFile(path.join(dist, ".command-build.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && !requireSnapshot) return { root, snapshot: null };
    throw Error("emitted acceptance needs this build's immutable input receipt", { cause: error });
  }
  if (
    receipt.abi !== "command-build/1" ||
    receipt.compilerExit !== 0 ||
    path.resolve(receipt.origin) !== root ||
    path.resolve(receipt.output) !== (sealedBuild?.output ?? dist) ||
    typeof receipt.manifest !== "string"
  )
    throw Error("invalid emitted build input receipt");
  const manifestPath = await realpath(receipt.manifest);
  const storage = path.join(root, ".cache", "command-inputs");
  if (!inside(storage, path.relative(storage, manifestPath)))
    throw Error("build input manifest escaped owned snapshots");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (
    manifest.abi !== "command-input-snapshot/1" ||
    manifest.identity !== receipt.snapshot ||
    manifest.origin !== root
  )
    throw Error("build input manifest does not match emitted receipt");
  const frozen = path.dirname(manifestPath);
  for (const name of [
    "symbols.lock.json",
    "symbols.acceptance.json",
    ...manifest.files.filter((file) => file.name.startsWith("reports/")).map((file) => file.name),
  ]) {
    const item = manifest.files.find((file) => file.name === name);
    if (!item) {
      if (name === "symbols.lock.json") throw Error("build snapshot has no symbol lock");
      continue;
    }
    if (digest(await readFile(path.join(frozen, name))) !== item.hash)
      throw Error("build acceptance input changed: " + name);
  }
  const documentScope = emittedDocumentScope(receipt);
  return {
    root: frozen,
    snapshot: receipt.snapshot,
    manifest: manifestPath,
    semanticAdmission: receipt.semanticAdmission ?? "locked",
    ...(documentScope ? { documentScope } : {}),
  };
}

export async function auditEmittedSymbols({
  root,
  dist = path.join(root, "dist"),
  collections,
  requireSnapshot = false,
  sealedBuild,
}) {
  root = path.resolve(root);
  dist = path.resolve(dist);
  const inputs = await emittedAcceptanceInputs(root, dist, requireSnapshot, sealedBuild);
  const lock = await readSymbolLock(inputs.root);
  let buildDisplay;
  const displayDerivations = new Map();
  const positionFailureAudits = new Set();
  const names = collections ?? inputs.documentScope?.collections ?? Object.keys(lock.collections);
  if (inputs.documentScope && keyOf([...names].sort()) !== keyOf(inputs.documentScope.collections))
    throw Error("document artifact audit must include every selected collection");
  const packCache = createNavigationRecordPackCache();
  const readers = new Map(),
    blocks = [],
    failures = [],
    pages = [],
    orphanPages = [];
  function readerFor(base, roots = []) {
    const identity = base + "\0" + keyOf(roots);
    let reader = readers.get(identity);
    if (reader) readers.delete(identity);
    else reader = createNavigationRecordReader({ base, roots, packCache });
    readers.set(identity, reader);
    // A completed page is never revisited. Keep nearby capability views and
    // one shared physical cache, independent of the number of corpus pages.
    while (readers.size > 4) readers.delete(readers.keys().next().value);
    return reader;
  }
  for (const collection of names.sort()) {
    if (!Object.hasOwn(lock.collections, collection) || !inside(dist, collection))
      throw Error("unknown emitted collection");
    const directory = path.join(dist, collection);
    let files;
    try {
      const all = (await readdir(directory))
        .filter((file) => file.endsWith(".html") && file !== "index.html")
        .sort();
      const expected = new Set(
        selectedDocumentNames(
          inputs.documentScope,
          collection,
          Object.keys(lock.collections[collection].documents),
        ).map((name) => name.replace(/\.md$/u, ".html")),
      );
      files = all.filter((file) => expected.has(file));
      orphanPages.push(...all.filter((file) => !expected.has(file)).map((file) => collection + "/" + file));
      if (inputs.documentScope)
        failures.push(
          ...all
            .filter((file) => !expected.has(file))
            .map((file) => ({
              page: collection + "/" + file,
              reason: "unselected-document-in-scoped-artifact",
            })),
        );
      for (const file of expected)
        if (!all.includes(file))
          failures.push({
            page: collection + "/" + file,
            reason: "missing-current-emitted-page",
          });
    } catch (error) {
      failures.push({
        collection,
        reason: "missing-emitted-collection",
        error: error.message,
      });
      continue;
    }
    for (const name of files) {
      const page = collection + "/" + name;
      const parsed = emittedBlocks(await readFile(path.join(directory, name), "utf8"));
      const found = parsed.blocks;
      const shardPacks = new Map();
      for (const shard of parsed.shards) {
        try {
          const packed = shard.file && payloadPackReference(shard.file),
            file = packed ? packed.file : shard.file;
          if (!file || !inside(dist, path.relative(dist, path.resolve(directory, file))))
            throw Error("shard path escaped delivery root");
          let payload = packed ? shardPacks.get(file) : null;
          if (!payload) {
            const bytes = await readFile(path.resolve(directory, file));
            if (digest(bytes) !== (packed ? packed.location.pack : shard.digest))
              throw Error("emitted shard digest mismatch");
            payload = unwrapPayload(bytes);
            if (packed) shardPacks.set(file, payload);
          }
          if (packed) {
            const { offset, bytes: length } = packed.location;
            if (offset + length > payload.length) throw Error("emitted shard pack range exceeds body");
            payload = payload.subarray(offset, offset + length);
            if (digest(wrapPayload(payload)) !== shard.digest)
              throw Error("emitted logical shard digest mismatch");
          }
          const html = placeShardContent(
            gunzipSync(payload, { maxOutputLength: 64 * 1024 ** 2 }).toString("utf8"),
            shard.placement,
          );
          found.push(...emittedBlocks(html, { fragment: true, shard: shard.id }).blocks);
        } catch (error) {
          failures.push({
            page,
            shard: shard.id,
            reason: "unreadable-body-shard",
            error: error.message,
          });
        }
      }
      pages.push({ page, blocks: found.length, shards: parsed.shards.length });
      for (const block of found) {
        const row = {
          page,
          language: block.language,
          declaredLanguage: block.declaredLanguage,
          artifact: block.artifact,
          owner: block.owner,
          shard: block.shard,
          sourceHash: block.sourceHash,
          bound: Boolean(block.map),
          status: "unbound-example",
        };
        if (block.map) {
          try {
            if (!parsed.symbolBase) throw Error("bound code has no navigation runtime base");
            const base = path.resolve(directory, parsed.symbolBase);
            if (!inside(dist, path.relative(dist, base)))
              throw Error("navigation base escaped delivery root");
            const reader = readerFor(base, parsed.symbolRecords),
              mapping = await reader.read(block.map);
            if (mapping.kind !== "excerpt") throw Error("bound code does not have an excerpt mapping");
            const index = await reader.read(mapping.index);
            const failureAuditKey = base + "\0" + mapping.index.hash;
            if (!positionFailureAudits.has(failureAuditKey)) {
              failures.push(...(await deliveredPositionFailures(reader, mapping.index)));
              positionFailureAudits.add(failureAuditKey);
            }
            row.project = index.project;
            row.file = mapping.file;
            row.index = mapping.index;
            row.map = block.map;
            row.snapshot = index.snapshot;
            row.request = index.request;
            row.rootAdmission = assessSemanticRoot({
              id: index.project,
              project: lock.projects[index.project],
              root: mapping.index.hash,
              request: index.request,
              admission: inputs.semanticAdmission,
            });
            row.lockMatches = row.rootAdmission.status === "accepted";
            const locked = lock.projects[index.project];
            // Display code windows may be deterministically refreshed from the
            // accepted root. Verify that specific derivation; never pick a newer
            // receipt or waive an unexplained different semantic candidate.
            if (
              !row.lockMatches &&
              locked?.index &&
              projectRequestKey(index.project, locked) === index.request
            ) {
              const graph = new NavigationGraph(cachePath(root, "symbols"));
              const accepted = await graph.root(locked.index);
              // A later theme/parser edit is not an input of this artifact.
              // Authenticate and use its frozen renderer for the exact replay.
              buildDisplay ??= inputs.snapshot
                ? await emittedDisplayRefresh(inputs)
                : {
                    refresh: refreshNavigationDisplay,
                    deliver: deliverFrozenSources,
                    safety: (cache, index) =>
                      projectNavigationSourceSafety(cache, index, loadSourceSafety(root)),
                  };
              let derived = displayDerivations.get(locked.index + "\0" + mapping.index.hash);
              if (!derived) {
                try {
                  derived = await buildDisplay.refresh(graph, accepted.ref);
                  // The consumer then appends frozen snapshot bytes for cited files
                  // the provider never opened. Replay that exact step for the names
                  // the artifact adds; the hash must still match bit for bit.
                  const added = await addedFiles(
                    reader,
                    index.files,
                    graph,
                    (await graph.read(derived)).files,
                  );
                  if (added.length)
                    derived = (
                      await buildDisplay.deliver(
                        cachePath(root, "symbols"),
                        { ref: derived, value: await graph.read(derived) },
                        added,
                      )
                    ).ref;
                  if (buildDisplay.safety)
                    derived = (
                      await buildDisplay.safety(cachePath(root, "symbols"), {
                        ref: derived,
                        value: await graph.read(derived),
                      })
                    ).ref;
                } finally {
                  if (inputs.snapshot) {
                    const { readerCodePool } = await import(
                      pathToFileURL(path.join(inputs.root, "srcs/compiler/renderer/code/code-display.mjs"))
                        .href
                    );
                    await readerCodePool.close();
                  }
                }
                displayDerivations.set(locked.index + "\0" + mapping.index.hash, derived);
              }
              row.lockMatches = derived.hash === mapping.index.hash;
              row.rootAdmission = {
                status: row.lockMatches ? "accepted" : "rejected",
                reason: row.lockMatches ? "verified-display-derivation" : "unverified-display-derivation",
              };
              row.lockedDerivation = {
                accepted: locked.index,
                actual: mapping.index.hash,
                expected: derived.hash,
                reason: "display-only-refresh",
                verified: row.lockMatches,
              };
              if (buildDisplay.evidence) row.lockedDerivation.renderer = buildDisplay.evidence;
            }
            // Inspect the ACTUAL delivered source metadata, not just capability labels.
            const contexts = await deliveredFileContexts(reader, mapping.index, mapping.file);
            row.contextCoverage = await assessDeliveredContexts(reader, block.language, contexts);
            row.status =
              row.contextCoverage.find((context) => context.status.startsWith("missing-"))?.status ??
              row.contextCoverage.find((context) => context.status === "partial-requires-scope-audit")
                ?.status ??
              row.contextCoverage[0].status;
            row.variants = contexts.map((context) => context.variant).filter(Boolean);
            row.positionHover = contexts.every((context) => Boolean(context.metadata.hovers));
            row.semanticScope = contexts[0].metadata.semanticScope ?? null;
            row.fileSourceHash = contexts[0].metadata.hash;
            if (!row.lockMatches)
              failures.push({
                page,
                project: row.project,
                reason: row.rootAdmission.reason,
              });
            if (READER_LANGUAGES.includes(block.language))
              for (const context of row.contextCoverage) {
                if (!context.status.startsWith("missing-")) continue;
                failures.push({
                  page,
                  artifact: row.artifact,
                  project: row.project,
                  language: row.language,
                  file: row.file,
                  snapshot: row.snapshot,
                  request: row.request,
                  sourceHash: context.sourceHash,
                  contexts: [context.variant],
                  reason: context.status,
                });
              }
            if (READER_LANGUAGES.includes(block.language) && !row.status.startsWith("missing-")) {
              row.readerCapabilities = [];
              for (const context of contexts) {
                const capabilities = await reader.query({
                  op: "reader",
                  index: mapping.index,
                  variant: context.variant,
                  file: mapping.file,
                  featureOp: "capabilities",
                });
                row.readerCapabilities.push({
                  variant: context.variant ?? "default",
                  ...capabilities,
                });
                const required = [
                  "symbolSearch",
                  "outline",
                  "diagnostics",
                  "inlayHints",
                  "documentHighlights",
                  "callHierarchy",
                  "typeHierarchy",
                ];
                const incomplete =
                  capabilities.status !== "result"
                    ? ["reader"]
                    : required.filter((feature) => {
                        const value = capabilities.features?.[feature];
                        return (
                          !value ||
                          !["result", "queried-empty", "unsupported"].includes(value.status) ||
                          (value.status === "unsupported" && !value.reason)
                        );
                      });
                for (const feature of incomplete)
                  failures.push({
                    page,
                    artifact: row.artifact,
                    project: row.project,
                    language: row.language,
                    file: row.file,
                    snapshot: row.snapshot,
                    request: row.request,
                    sourceHash: context.metadata.hash,
                    contexts: [context.variant ?? "default"],
                    feature,
                    reason: "missing-reader-features",
                    state: capabilities.features?.[feature] ?? capabilities,
                  });
              }
            }
            if (row.status.endsWith("browser-acceptance") || row.status === "partial-requires-scope-audit") {
              if (!row.positionHover)
                failures.push({
                  page,
                  artifact: row.artifact,
                  reason: "claimed-hover-without-delivered-table",
                });
            }
          } catch (error) {
            row.status = "delivery-read-failed";
            row.error = error.message;
            failures.push({
              page,
              artifact: row.artifact,
              reason: row.status,
              error: row.error,
            });
          }
        }
        blocks.push(row);
      }
    }
  }
  const languages = {};
  for (const block of blocks) {
    const language = (languages[block.language] ??= {
      blocks: 0,
      bound: 0,
      statuses: {},
    });
    language.blocks++;
    language.bound += Number(block.bound);
    language.statuses[block.status] = (language.statuses[block.status] ?? 0) + 1;
  }
  const samples = stratifiedSamples(
    blocks
      .filter((b) => b.bound)
      .flatMap((block) =>
        (block.variants?.length ? block.variants : [undefined]).map((variant) => ({
          ...block,
          variant,
          sourceFile: block.file,
          file: `${block.page}#${block.artifact}`,
        })),
      ),
  ).map(({ file, sourceFile, ...block }) => ({ ...block, file: sourceFile }));
  const cohorts = {};
  for (const cohort of ["production", "fixtures"]) {
    const rows = blocks.filter((block) => isSemanticExamplePage(block.page) === (cohort === "fixtures"));
    cohorts[cohort] = {
      blocks: rows.length,
      bound: rows.filter((block) => block.bound).length,
      languages: Object.fromEntries(
        [...new Set(rows.map((block) => block.language))].map((language) => [
          language,
          {
            blocks: rows.filter((block) => block.language === language).length,
            bound: rows.filter((block) => block.language === language && block.bound).length,
          },
        ]),
      ),
    };
  }
  const report = {
    version: 1,
    kind: "emitted-static-symbol-acceptance",
    generatedAt: new Date().toISOString(),
    boundary:
      "Actual local emitted resources only; not a claim of online PRE, browser behavior, or language-server parity",
    dist,
    inputs,
    status: failures.length ? "failed" : "requires-browser-acceptance",
    languages,
    cohorts,
    totals: {
      pages: pages.length,
      blocks: blocks.length,
      bound: blocks.filter((b) => b.bound).length,
      failures: failures.length,
    },
    pages,
    orphanPages,
    failures,
    samples,
    // Complete delivered population, not just stratified browser samples.
    // Release decisions must not accidentally ignore a different file/context
    // because the sample picker already selected the same language elsewhere.
    deliveries: blocks.filter((block) => block.bound),
  };
  return applyAcceptancePolicy(report, lock, await readAcceptancePolicy(inputs.root, lock));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let root = process.cwd(),
    dist,
    output;
  let requireSnapshot = false;
  const collections = [];
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i],
      value = process.argv[i + 1];
    if (!value || value.startsWith("--")) throw Error(`missing value for ${key}`);
    if (key === "--root") root = path.resolve(value);
    else if (key === "--dist") dist = path.resolve(value);
    else if (key === "--output") output = path.resolve(value);
    else if (key === "--collection") collections.push(value);
    else if (key === "--require-snapshot" && ["true", "false"].includes(value))
      requireSnapshot = value === "true";
    else throw Error(`unknown argument: ${key}`);
  }
  const report = await auditEmittedSymbols({
    root,
    dist,
    collections: collections.length ? collections : undefined,
    requireSnapshot,
  });
  if (output) await atomicWrite(output, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        status: report.status,
        totals: report.totals,
        languages: report.languages,
        output,
      },
      null,
      2,
    ),
  );
  if (report.status === "failed") process.exitCode = 1;
}
