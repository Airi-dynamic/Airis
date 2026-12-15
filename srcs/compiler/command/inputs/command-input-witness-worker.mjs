/** Resident metadata validation and byte-level verification of frozen dependencies. */
import { parentPort, workerData } from "node:worker_threads";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { digest } from "../../storage/content-identity.mjs";
import { stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import { nativeStat } from "../../execution/native/native-stat.mjs";
const stat = (file) => {
  try {
    return lstatSync(file, { bigint: true, throwIfNoEntry: false });
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes(e.code)) return null;
    throw e;
  }
};
const fields = (value) => value?.split(":").map(BigInt);
const matches = (s, f) =>
  Boolean(
    s && f && s.dev === f[0] && s.ino === f[1] && s.size === f[2] && s.mtimeNs === f[3] && s.ctimeNs === f[4],
  );
const files = workerData.files.map((f) => ({
  ...f,
  source: path.join(workerData.origin, f.name),
  sourceFields: fields(f.stamp),
}));
const batches = [];
if (nativeStat) {
  const candidates = files.filter(
    (f) => f.sourceFields && f.link === undefined && !f.source.includes("\0") && !f.stamp.includes("\0"),
  );
  for (let at = 0; at < candidates.length; at += 1024) {
    const selected = candidates.slice(at, at + 1024),
      batch = {
        files: selected,
        sourceBytes: Buffer.from(selected.flatMap((f) => [f.source, f.stamp]).join("\0") + "\0"),
      };
    for (const [slot, f] of selected.entries()) {
      f.batch = batch;
      f.slot = slot;
    }
    batches.push(batch);
  }
}
function verifyBytes(f) {
  const cached = path.join(workerData.root, f.name);
  if (f.link !== undefined)
    return (
      readlinkSync(cached) === f.link &&
      realpathSync(f.source) === path.resolve(path.dirname(f.source), f.link)
    );
  const before = stat(cached);
  const known = fields(f.cachedStamp);
  if (!before?.isFile() || !matches(before, known) || (Number(before.mode) & 0o777) !== (f.mode & ~0o222))
    return false;
  const bytes = readFileSync(cached);
  return (
    digest(bytes) === f.hash &&
    bytes.equals(readFileSync(f.source)) &&
    matches(stat(f.source), f.sourceFields) &&
    matches(stat(cached), known)
  );
}
parentPort.on("message", (mode) => {
  try {
    const updated = [];
    if (mode === "full") {
      let completed = 0;
      for (const f of files) {
        if (!verifyBytes(f)) return parentPort.postMessage({ valid: false });
        if (++completed === 256 || f === files.at(-1)) {
          parentPort.postMessage({ completed, object: f.name });
          completed = 0;
        }
      }
      return parentPort.postMessage({ valid: true, updated });
    }
    for (const batch of batches) {
      batch.sourceFlags = nativeStat.matching(batch.sourceBytes, batch.files.length);
    }
    for (const f of files) {
      if (f.link !== undefined) {
        if (realpathSync(f.source) !== path.resolve(workerData.origin, path.dirname(f.name), f.link)) {
          parentPort.postMessage({ valid: false });
          return;
        }
        continue;
      }
      // Matching ctime/inode proves the previously checked mode as well. Avoid
      // allocating five BigInts per unchanged origin file. Recent entries still
      // take the byte-authenticated JS path, just like uncertain native results.
      if (!f.stable || !f.batch?.sourceFlags[f.slot]) {
        const source = stat(f.source);
        if (
          !source?.isFile() ||
          !matches(source, f.sourceFields) ||
          (Number(source.mode) & 0o777) !== f.mode
        ) {
          parentPort.postMessage({ valid: false });
          return;
        }
        if (!f.stable) {
          if (digest(readFileSync(f.source)) !== f.hash || !matches(stat(f.source), f.sourceFields)) {
            parentPort.postMessage({ valid: false });
            return;
          }
          f.stable = stableTimestamp(source);
        }
      }
    }
    parentPort.postMessage({ valid: true, updated });
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EINVAL", "EISDIR", "ELOOP"].includes(error.code))
      parentPort.postMessage({ valid: false });
    else parentPort.postMessage({ error: error.message });
  }
});
