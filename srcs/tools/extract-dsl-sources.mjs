import path from "node:path";
import { fileURLToPath } from "node:url";
import { opendir } from "node:fs/promises";
import { loadCollectionModes } from "../scripts/config-runtime.mjs";
import { documentMode } from "../scripts/page/document-catalog.mjs";
import { InputSnapshot } from "../compiler/storage/dependencies/inputs.mjs";
import { semanticSnapshotClosure, closureKey } from "../compiler/storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../compiler/storage/dependencies/phase-package-key.mjs";
import { buildDslSourceInventory } from "../compiler/dsl-inspection/inventory/dsl-source-inventory.mjs";
import { outputsValidEach } from "../compiler/output/transaction.mjs";
import { fileDigest } from "../compiler/storage/dependencies/file-digest.mjs";

const repository = fileURLToPath(new URL("../../", import.meta.url));

async function* markdownFiles(directory, prefix) {
  const entries = await opendir(directory);
  let collection;
  for await (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const identity = prefix + "/" + entry.name;
    if (identity === "docs/playground") continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(file, identity);
    else if (entry.isFile() && entry.name.endsWith(".md")) {
      // Only an explicit source selection may opt a disabled draft back in.
      // The downstream compiler receives every inventory entry as --document.
      collection ??= loadCollectionModes(directory);
      if (documentMode(collection, entry.name) !== "off") yield { file, identity };
    }
  }
}

async function* sourceFiles(root, selected) {
  if (selected) {
    for (const identity of selected) yield { identity, file: path.join(root, identity) };
  } else yield* markdownFiles(path.join(root, "docs"), "docs");
}

async function* inputs(root, selected) {
  for await (const { file, identity } of sourceFiles(root, selected)) {
    yield {
      identity,
      async observe(previous) {
        const snapshot = new InputSnapshot(previous ? { [file]: previous } : {}),
          captured = await snapshot.capture(file);
        return {
          digest: captured.hash,
          capture: snapshot.records[file],
          async read() {
            const value = captured.bytes ? captured : await snapshot.capture(file, true);
            return { digest: value.hash, text: value.bytes.toString("utf8") };
          },
        };
      },
    };
  }
}

export async function extractDslSources({
  root = repository,
  signal,
  onProgress,
  exportRaw = true,
  sources,
  directory = path.join(root, ".cache/site/playground/dsl-sources"),
} = {}) {
  const snapshot = new InputSnapshot(),
    closure = await semanticSnapshotClosure(root, snapshot, [
      fileURLToPath(
        new URL("../compiler/dsl-inspection/inventory/dsl-source-inventory.mjs", import.meta.url),
      ),
    ]),
    lock = await snapshot.hash(path.join(root, "srcs/package-lock.json")),
    implementation = closureKey(
      root,
      closure,
      "dsl-source-inventory/2",
      await phasePackageKey(root, snapshot, closure, lock),
      process.version,
    );
  return buildDslSourceInventory({
    root: directory,
    inputs: inputs(root, sources),
    implementation,
    validateOutputs: outputsValidEach,
    digestFile: fileDigest,
    signal,
    onProgress,
    exportRaw,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = repository,
    result = await extractDslSources({
      onProgress({ documents, parsed, reused }) {
        if (documents % 25 === 0)
          process.stderr.write(`DSL source documents: ${documents}; parsed ${parsed}; reused ${reused}\n`);
      },
    });
  process.stdout.write(
    JSON.stringify(
      {
        directory: path.join(root, ".cache/site/playground/dsl-sources", result.directory),
        documents: result.documents,
        blocks: result.blocks,
        counts: result.counts,
        work: result.work,
      },
      null,
      2,
    ) + "\n",
  );
}
