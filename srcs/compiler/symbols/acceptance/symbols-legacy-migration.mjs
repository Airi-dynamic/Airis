/** Explicit migration of an existing root, not language-service acceptance.
 * Never selects a receipt or changes coverage to make a release pass. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { NavigationGraph, NAV_VARIANT_ABI } from "../symbols-graph.mjs";
import { loadPrebuiltProject, validateNavigationIndex } from "../reader/symbols-consumer.mjs";
import { captureGitSnapshot } from "../symbols-snapshot.mjs";
import { verifySemanticEvidence } from "../symbols-validation.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { hash, relativePath, projectRequestKey, validateSymbolLock } from "../symbols-contract.mjs";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";

export function assertMigrationIdentity({ id, project, index, snapshot }) {
  if (index.project !== id || index.request !== projectRequestKey(id, project))
    throw Error("legacy migration: compilation request differs from frozen lock");
  if (index.snapshot !== snapshot.digest || index.inventory !== keyOf(snapshot.files))
    throw Error("legacy migration: source snapshot or inventory differs");
}

export async function verifyLegacyRoot({ root, id, index }) {
  relativePath(id, "migration project");
  hash(index, "explicit migration root");
  const lockBytes = await readFile(path.join(root, "symbols.lock.json"));
  const lock = validateSymbolLock(JSON.parse(lockBytes)),
    project = lock.projects[id];
  if (!project) throw Error("legacy migration: unknown project " + id);
  if (project.index && project.index !== index)
    throw Error("legacy migration cannot replace an accepted root");
  const cache = cachePath(root, "symbols"),
    graph = new NavigationGraph(cache);
  // This verifies the exact root, every CAS edge and original provider reports.
  // No display refresh, provider execution or implicit cache-root fallback.
  const loaded = await loadPrebuiltProject(
    cache,
    id,
    { ...project, index },
    { display: false, full: true, evidenceFull: true },
  );
  const snapshot = await captureGitSnapshot({ root, cache, id, project });
  assertMigrationIdentity({ id, project, index: loaded.value, snapshot });
  const contexts =
    loaded.value.abi === NAV_VARIANT_ABI
      ? await Promise.all(
          Object.entries(loaded.value.variants).map(async ([variant, ref]) => ({
            variant,
            value: await graph.read(ref),
          })),
        )
      : [{ variant: "default", value: loaded.value }];
  for (const { value } of contexts) {
    validateNavigationIndex(value, { id, request: projectRequestKey(id, project), display: false });
    assertMigrationIdentity({ id, project, index: value, snapshot });
    await verifySemanticEvidence(cache, value);
  }
  let sourceFiles = 0,
    dependencyInventoryOmissions = 0;
  const missingSourceFiles = [];
  for (const [name, source] of Object.entries(snapshot.files)) {
    const ref = await graph.lookup(loaded.value.files, name);
    // Configuration/opaque inputs need not be reader-delivered source files.
    if (!ref) {
      if (source.role === "dependency") {
        dependencyInventoryOmissions++;
        continue;
      }
      if (source.language) {
        if (loaded.value.coverage[source.language]?.status === "complete")
          throw Error("legacy migration: complete coverage omitted source: " + name);
        missingSourceFiles.push({
          file: name,
          hash: source.hash,
          language: source.language,
          reason: "legacy-source-not-delivered",
        });
      }
      continue;
    }
    const file = await graph.read(ref);
    if (file.hash !== source.hash) throw Error("legacy migration: delivered source differs: " + name);
    sourceFiles++;
  }
  return {
    schema: "LegacyRootMigration/1",
    status: "verified",
    project: id,
    index,
    request: loaded.value.request,
    snapshot: snapshot.digest,
    inventory: loaded.value.inventory,
    projectDigest: keyOf(project),
    lockDigest: digest(lockBytes),
    coverage: loaded.value.coverage,
    contexts: contexts.map(({ variant, value }) => ({
      variant,
      coverage: value.coverage,
      validation: value.validation,
    })),
    closureObjects: loaded.resources.length,
    sourceFiles,
    missingSourceFiles,
    dependencyInventoryOmissions,
    dependencyBoundary:
      "Inventory omissions are not missing navigation targets; dependency semantics and source delivery are limited to actual targets, not the whole SDK.",
    sourceDelivery: missingSourceFiles.length ? "partial" : "complete",
    languageServerStarts: 0,
    semanticRpcRequests: 0,
    published: false,
    boundary:
      "Verified existing resource identity and original evidence only. Coverage is unchanged; browser and release acceptance are still required.",
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [id, index, output] = process.argv.slice(2);
  if (!output) throw Error("usage: symbols-legacy-migration.mjs PROJECT EXACT_ROOT RECEIPT");
  const proof = await verifyLegacyRoot({ root: process.cwd(), id, index });
  await atomicWrite(path.resolve(output), canonical(proof) + "\n");
  console.log(
    JSON.stringify({
      schema: proof.schema,
      status: proof.status,
      project: proof.project,
      index: proof.index,
      closureObjects: proof.closureObjects,
      sourceFiles: proof.sourceFiles,
      missingSourceFiles: proof.missingSourceFiles.length,
      sourceDelivery: proof.sourceDelivery,
      languageServerStarts: 0,
      semanticRpcRequests: 0,
      receipt: path.resolve(output),
    }),
  );
}
