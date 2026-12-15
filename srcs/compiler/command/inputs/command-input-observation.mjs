/** Request-local authentication shared by version preparation and frozen reuse.
 * Complete kernel observations and full metadata/byte checks remain separate
 * paths. Tokens are issued only for an authenticated capture. */
import path from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { digest } from "../../storage/content-identity.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import { commandDirectoriesMatch } from "./command-input-scope.mjs";
import { observeCapturedOrigin, consumeCapturedOrigin } from "./command-origin-inventory.mjs";
import { nativeStat } from "../../execution/native/native-stat.mjs";
const stamp = (file) => {
  try {
    return fileStamp(lstatSync(file, { bigint: true }));
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes(e.code)) return null;
    throw e;
  }
};
const decodedStamps = new WeakMap(),
  stableAuthors = new WeakSet();
const inputPaths = new WeakMap();
const pathsFor = (capture, f) => {
  let known = inputPaths.get(f);
  if (!known || known.origin !== capture.manifest.origin || known.root !== capture.root) {
    known = {
      origin: capture.manifest.origin,
      root: capture.root,
      source: path.join(capture.manifest.origin, f.name),
    };
    inputPaths.set(f, known);
  }
  return known;
};
// Keep nanosecond/inode precision without formatting 120k BigInts on each
// no-op. The manifest remains the portable, content-authenticated record.
const matches = (s, record, key) => {
  if (!s) return false;
  let known = decodedStamps.get(record);
  if (!known) {
    known = {};
    decodedStamps.set(record, known);
  }
  if (known[key]?.value !== record[key])
    known[key] = { value: record[key], fields: record[key]?.split(":").map(BigInt) };
  const f = known[key].fields;
  return Boolean(
    f && s.dev === f[0] && s.ino === f[1] && s.size === f[2] && s.mtimeNs === f[3] && s.ctimeNs === f[4],
  );
};

// A missing/overflowed watcher does not make the native stat reader unavailable.
// Use the same complete file checks as the worker fallback, without cloning the
// entire manifest into fresh workers after every newly accepted capture.
function nativeFilesMatch(capture) {
  if (typeof nativeStat?.matchingFiles !== "function") return undefined;
  let rows = [];
  const check = () => {
    const result = nativeStat.matchingFiles(Buffer.from(rows.join("")), rows.length);
    return result?.length === rows.length && result.every((flag) => flag === 1);
  };
  try {
    for (const file of capture.manifest.files) {
      if (file.link !== undefined) continue;
      const source = pathsFor(capture, file).source;
      if (source.includes("\0") || file.stamp.includes("\0")) return undefined;
      rows.push(source + "\0" + file.stamp + ":" + file.mode + "\0");
      if (rows.length === 1024) {
        if (!check()) return false;
        rows = [];
      }
    }
    return !rows.length || check();
  } catch {
    // An unavailable optional accelerator retains the portable observation.
    return undefined;
  }
}
/** Directory membership and file identity are independent of content hashes.
 * Check their metadata or a privately issued complete native observation. */
export function inputWitnessMatches(capture) {
  const observed = observeCapturedOrigin(capture);
  if (observed) return consumeCapturedOrigin(observed, capture);
  const m = capture.manifest;
  if (!commandDirectoriesMatch(m)) return false;
  for (const name of m.missing) if (stamp(path.join(m.origin, name)) !== null) return false;
  const nativeMatched = nativeFilesMatch(capture);
  if (nativeMatched === false) return false;
  // Author inputs remain mutable. Managed snapshot bytes are consumed and
  // authenticated only by their actual readers or explicit full verification.
  for (const f of m.files) {
    if (f.link !== undefined) {
      try {
        if (
          realpathSync(path.join(m.origin, f.name)) !== path.resolve(m.origin, path.dirname(f.name), f.link)
        )
          return false;
      } catch (e) {
        if (["ENOENT", "ENOTDIR", "EINVAL"].includes(e.code)) return false;
        throw e;
      }
      continue;
    }
    if (nativeMatched) continue;
    const file = pathsFor(capture, f).source,
      s = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!s?.isFile() || !matches(s, f, "stamp") || (Number(s.mode) & 0o777) !== f.mode) return false;
  }
  for (const f of m.files) {
    if (f.link !== undefined) continue;
    const { source: file } = pathsFor(capture, f);
    if (!f.stable && !stableAuthors.has(f)) {
      const s = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (
        !s?.isFile() ||
        !matches(s, f, "stamp") ||
        digest(readFileSync(file)) !== f.hash ||
        stamp(file) !== f.stamp
      )
        return false;
      if (stableTimestamp(s)) stableAuthors.add(f);
    }
  }
  return true;
}

const observations = new WeakMap();
export async function observeInputWitness(capture, { pool, createPool } = {}) {
  const m = capture.manifest;
  let valid;
  const observed = observeCapturedOrigin(capture);
  if (observed) valid = consumeCapturedOrigin(observed, capture);
  else {
    if (typeof nativeStat?.matchingFiles !== "function") pool ??= createPool?.();
    if (pool?.capture === capture) {
      if (!commandDirectoriesMatch(m)) return null;
      for (const name of m.missing) if (stamp(path.join(m.origin, name)) !== null) return null;
      valid = await pool.validate();
    } else valid = inputWitnessMatches(capture);
  }
  if (!valid) return null;
  const token = Object.freeze({});
  observations.set(token, capture);
  return token;
}
export function consumeInputObservation(token, capture) {
  if (observations.get(token) !== capture) return false;
  observations.delete(token);
  return true;
}

export function invalidateInputObservation(token) {
  observations.delete(token);
}
