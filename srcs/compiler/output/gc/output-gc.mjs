import { lstat, readdir, unlink, rmdir } from "node:fs/promises";
import path from "node:path";
import { isSiteInlineAppOutput } from "../../../src/shared/wire/inline-app-path.mjs";
import { mediaPayload } from "../../../plugins/markdown/media-fence.mjs";
import { outputPath } from "../output-path.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { ioConcurrency } from "../../../scripts/config/hardware.mjs";
import { outputReceiptControls } from "../output-receipt.mjs";
import { liveReaderStylePattern, readerStyleBodyPattern } from "../../renderer/assets/shared-resources.mjs";

// Resource identity is also used by delivery consumers. Retirement ownership
// comes from the complete output manifest, independently of this classification.
export const isCompilerResource = (relative) =>
  isSiteInlineAppOutput(relative) ||
  liveReaderStylePattern.test(relative) ||
  readerStyleBodyPattern.test(relative) ||
  mediaPayload.test(relative.split("/").slice(-2).join("/")) ||
  /(?:^|\/)(?:_assets|symbol-assets|symbol-packs|symbol-records|search-assets|content-shards|toc-ranges|search-seeds|reading-map|demo-assets)\/[a-f0-9]{64}\.(?:bin|json|css|js)$/.test(
    relative,
  ) ||
  /^_assets\/[a-f0-9]{64}\.(?:woff2|txt)$/.test(relative) ||
  /(?:^|\/)search-release-[a-f0-9]{64}\.json$/.test(relative);

// A retired live style entry cannot be re-adopted by content address on rollback.
export const deferOutputRetirement = (relative) =>
  isCompilerResource(relative) && !liveReaderStylePattern.test(relative);

export const OUTPUT_CONTROL_FILES = Object.freeze([
  ".command-build.json",
  ".build-stamp.json",
  ".build-receipt.json",
]);
const controlFiles = new Set(OUTPUT_CONTROL_FILES);
export const isOutputControl = (name) => controlFiles.has(name);

async function outputDirectory(directory) {
  try {
    if (!(await lstat(directory)).isDirectory())
      throw Error(`GC requires a real output directory: ${directory}`);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// Both collection modes use the receipt path validator and the same deletion
// checks. Validate the whole batch before removing its first file.
async function removeResources(root, names, dryRun, concurrency) {
  root = path.resolve(root);
  const paths = names.map((name) => [name, outputPath(root, name)]);
  if (!(await outputDirectory(root))) return { files: 0, bytes: 0 };
  const checked = new Map([[root, Promise.resolve(true)]]);
  const present = (directory) => {
    if (!checked.has(directory))
      checked.set(
        directory,
        (async () => (await present(path.dirname(directory))) && (await outputDirectory(directory)))(),
      );
    return checked.get(directory);
  };
  // Complete and drain all validation before any deletion is admitted.
  const prepared = await mapBoundedIO(paths, concurrency, async ([name, file]) => {
    if (!(await present(path.dirname(file)))) return null;
    try {
      const info = await lstat(file);
      if (!info.isFile()) throw Error(`refusing non-file compiler output: ${name}`);
      return { file, bytes: info.size };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return null;
  });
  const removed = await mapBoundedIO(prepared.filter(Boolean), concurrency, async (entry) => {
    try {
      if (!dryRun) await unlink(entry.file);
      return { files: 1, bytes: entry.bytes };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return { files: 0, bytes: 0 };
  });
  if (!dryRun) {
    const parents = new Set();
    for (const entry of prepared.filter(Boolean))
      for (let directory = path.dirname(entry.file); directory !== root; directory = path.dirname(directory))
        parents.add(directory);
    for (const directory of [...parents].sort((a, b) => b.length - a.length))
      await rmdir(directory).catch((error) => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      });
  }
  return removed.reduce((sum, row) => ({ files: sum.files + row.files, bytes: sum.bytes + row.bytes }), {
    files: 0,
    bytes: 0,
  });
}

/** Reconcile the closed output tree with the committed manifest and controls.
 * Run only while holding the build lock and after committing the new receipt.
 * A failed/interrupted pass is harmless: the next build scans again.
 */
export async function unreferencedOutputNames(root, outputs) {
  root = path.resolve(root);
  if (!(await outputDirectory(root))) return [];
  const live = new Set([...Object.keys(outputs), ...Object.keys(await outputReceiptControls(root))]);
  const stale = [];
  async function visit(directory, relative = "") {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file, name);
      else if (!isOutputControl(name) && !live.has(name)) {
        if (!entry.isFile()) throw Error(`refusing non-file compiler output: ${name}`);
        stale.push(name);
      }
    }
  }
  await visit(root);
  stale.sort((a, b) => a.localeCompare(b));
  return stale;
}
export async function gcUnreferencedOutputs(
  root,
  outputs,
  { dryRun = false, concurrency = ioConcurrency() } = {},
) {
  return removeResources(root, await unreferencedOutputNames(root, outputs), dryRun, concurrency);
}

/** Incremental form of gcUnreferencedOutputs. Valid only when a pass already
 * collected `before` and every write since then belongs to `after`: then the
 * output files on disk are exactly the retired names, controls and live ones. */
export async function removeRetiredOutputs(root, before, after, options = {}) {
  return removeRetiredBatch(root, before, after, await outputReceiptControls(root), options);
}

/** One maintenance pass holds the real producer lock throughout. Capture the
 * actual exported controls once for that lifetime; do not reparse their large
 * receipt or copy the complete live manifest for every small deletion batch. */
export async function createRetiredOutputRemover(root) {
  const ownerRoot = path.resolve(root),
    controls = await outputReceiptControls(root);
  return async (root, before, after, options = {}) => {
    if (path.resolve(root) !== ownerRoot) throw Error("retired output remover changed root");
    return removeRetiredBatch(root, before, after, controls, options);
  };
}
function removeRetiredBatch(
  root,
  before,
  after,
  controls,
  { dryRun = false, candidates, concurrency = ioConcurrency() } = {},
) {
  const retired = [...new Set(candidates ?? Object.keys(before))]
    .filter(
      (name) =>
        Object.hasOwn(before, name) &&
        !Object.hasOwn(after, name) &&
        !Object.hasOwn(controls, name) &&
        !isOutputControl(name),
    )
    .sort();
  return removeResources(root, retired, dryRun, concurrency);
}
