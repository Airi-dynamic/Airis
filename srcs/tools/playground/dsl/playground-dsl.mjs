import path from "node:path";
import { mkdir } from "node:fs/promises";
import { extractDslSources } from "../../extract-dsl-sources.mjs";
import { preparePlaygroundReview } from "../playground-review.mjs";
import { openDslSourceInventory } from "../../../compiler/dsl-inspection/inventory/dsl-source-inventory-reader.mjs";
import { prepareDslInspectionProduct } from "../../../compiler/dsl-inspection/dsl-inspection-product.mjs";
import { CompilerSession } from "../../../compiler/storage/store.mjs";
import { writeIfChanged } from "../playground-files.mjs";
import { loadCacheSettings } from "../../../scripts/config-runtime.mjs";
import { withTask, task } from "../../../platform/task-progress.mjs";
import { acquireReader } from "../../../compiler/storage/cache/disk-lifecycle.mjs";

/** The inventory is the complete original input, not a normalized Markdown
 * rewrite. Native composition will consume its paged reader and source scopes. */
export async function generateDsl({ root, signal, raw = false, selection, sources, frozen = false }) {
  if (!frozen) await preparePlaygroundReview(root, signal);
  const inventoryRoot = path.join(
    root,
    selection
      ? ".cache/site/playground/dsl-source-sets/" + selection.id
      : ".cache/site/playground/dsl-sources",
  );
  const inventory = await withTask("检查全部 DSL 原文输入", async (current) => {
    const files = current.meter("files", { unit: "文件" });
    const result = await extractDslSources({
      root,
      signal,
      exportRaw: raw,
      sources: sources ?? selection?.sources,
      directory: inventoryRoot,
      onProgress({ documents, parsed, reused, source }) {
        files.set(documents);
        current.current(source, `提取 ${parsed} 份，复用 ${reused} 份`);
        if (documents % 25 === 0)
          process.stderr.write(`DSL source documents: ${documents}; parsed ${parsed}; reused ${reused}\n`);
      },
    });
    files.seal(result.documents);
    return result;
  });
  const directory = path.join(inventoryRoot, inventory.directory);
  const reader = await openDslSourceInventory(inventoryRoot, {
      manifest: inventory,
    }),
    store = path.join(root, loadCacheSettings(root).buildCacheDir, "compiler/shared"),
    productFile = path.join(
      root,
      ".cache/site/playground/dsl",
      selection?.id ?? "",
      "catalogue-product.json",
    );
  let catalogue;
  let observation,
    meter,
    phase,
    releaseArtifacts,
    succeeded = false;
  try {
    await mkdir(store, { recursive: true });
    releaseArtifacts = await acquireReader(store, { purpose: "dsl-catalogue", waitMs: 60000, signal });
    const product = await prepareDslInspectionProduct({
      root,
      inventory: reader,
      session: new CompilerSession(store),
      signal,
      onProgress(value) {
        if (phase !== value.phase) {
          observation?.end();
          phase = value.phase;
          observation = task(
            phase === "sources"
              ? "准备源文件的检查目录"
              : phase === "build"
                ? "组合分页 DSL 检查目录"
                : "核实复用的检查目录资源",
          );
          meter = observation.meter("records", {
            total: value.total,
            unit: phase === "sources" ? "文件" : phase === "build" ? "块" : "资源",
          });
        }
        meter.set(value.completed);
        if (value.source) observation.current(value.source, "准备源文件的检查目录");
      },
    });
    await writeIfChanged(productFile, JSON.stringify({ store, ...product.product }) + "\n");
    catalogue = {
      file: productFile,
      built: product.built,
      records: product.manifest.root.count,
      groups: product.manifest.groups.length,
      work: product.work,
    };
    succeeded = true;
  } finally {
    try {
      observation?.end(succeeded ? "success" : signal?.aborted ? "cancelled" : "failed");
      reader.close();
    } finally {
      await releaseArtifacts?.();
    }
  }
  return {
    documents: inventory.documents,
    blocks: inventory.blocks,
    counts: inventory.counts,
    work: inventory.work,
    directory,
    raw: inventory.raw ? path.join(directory, inventory.raw.file) : null,
    catalogue,
    sourceInventory: { root: inventoryRoot, manifest: inventory },
  };
}
