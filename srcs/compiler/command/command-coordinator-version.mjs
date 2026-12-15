/** Coordinator imports and compiler-host imports have separate lifetimes. */
import path from "node:path";
import { readFileSync, lstatSync } from "node:fs";
import { importClosure } from "../storage/dependencies/module-closure.mjs";
import { keyOf, digest } from "../storage/content-identity.mjs";
import { fileStamp, stableTimestamp } from "../storage/dependencies/file-stamp.mjs";
import { relativeModuleSpecifiers } from "../../platform/module-specifiers.mjs";
const memo = new Map();
let memoBytes = 0;
const maximumMemoBytes = 8 * 2 ** 20;
const charge = (file, record) =>
  record.bytes.length +
  2 * (file.length + record.hash.length + record.stamp.length) +
  256 +
  (record.imports?.reduce((bytes, value) => bytes + value.length * 2 + 16, 0) ?? 0);
function trimMemo() {
  while (memoBytes > maximumMemoBytes && memo.size) {
    const [file, record] = memo.entries().next().value;
    memo.delete(file);
    memoBytes -= charge(file, record);
  }
}
function readCurrent(file) {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile())
    throw Object.assign(Error(`coordinator input is not a file: ${file}`), { code: "EISDIR" });
  const stamp = fileStamp(before),
    known = memo.get(file);
  if (known?.stable && known.stamp === stamp) {
    memo.delete(file);
    memo.set(file, known);
    return known.bytes;
  }
  const bytes = readFileSync(file);
  if (fileStamp(lstatSync(file, { bigint: true })) !== stamp)
    throw Error(`coordinator input changed while reading: ${file}`);
  if (known) {
    memoBytes -= charge(file, known);
    memo.delete(file);
  }
  const record = { bytes, hash: digest(bytes), stamp, stable: stableTimestamp(before), imports: null };
  memo.set(file, record);
  memoBytes += charge(file, record);
  trimMemo();
  return bytes;
}
function scanCurrent(bytes, file) {
  const record = memo.get(file);
  if (record?.bytes === bytes && record.imports) return record.imports;
  const imports = relativeModuleSpecifiers(bytes.toString("utf8"), file);
  if (record?.bytes === bytes) {
    memoBytes -= charge(file, record);
    record.imports = imports;
    memoBytes += charge(file, record);
    trimMemo();
  }
  return imports;
}
const contentHash = (file, bytes) => (memo.get(file)?.bytes === bytes ? memo.get(file).hash : digest(bytes));
export async function commandCoordinatorVersion(
  root,
  {
    entry = "srcs/compiler/command-service-cli.mjs",
    packageFiles = ["srcs/package.json", "srcs/package-lock.json"],
  } = {},
) {
  // The coordinator never imports rendering or language collectors. The frozen
  // BuildHost already selects its own fresh epoch when those inputs change.
  // Restarting the coordinator for every unrelated collector edit previously
  // drained active full builds and raced other clients for the same flock.
  const closure = await importClosure([path.join(root, entry)], {
    strict: true,
    read: readCurrent,
    scan: scanCurrent,
  });
  const packages = packageFiles.map((name) => {
    const file = path.join(root, name),
      bytes = readCurrent(file);
    return [name, contentHash(file, bytes)];
  });
  return keyOf(
    "frozen-command-coordinator/3",
    process.version,
    [...closure].map(([name, bytes]) => [path.relative(root, name), bytes ? contentHash(name, bytes) : null]),
    packages,
  );
}
