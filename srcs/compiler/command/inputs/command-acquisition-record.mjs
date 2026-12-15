/** A small acquisition head authenticates the complete immutable manifest.
 * Legacy full heads remain readable. Neither the head nor an in-memory digest
 * may authorize a changed physical manifest or a path outside copied storage. */
import path from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { digest } from "../../storage/cache/native-digest.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
const decoded = new Map(),
  proofs = new WeakMap();
let retainedBytes = 0;
const summaries = new Map();
let summaryBytes = 0;
const invalid = (message) => Object.assign(Error(message), { code: "INVALID_ACQUISITION_PROOF" });
function freeze(value) {
  if (value && typeof value === "object") {
    for (const member of Object.values(value)) freeze(member);
    Object.freeze(value);
  }
  return value;
}
function observe(file) {
  const s = lstatSync(file, { bigint: true });
  return { s, stamp: fileStamp(s) };
}
function forget(file) {
  const known = decoded.get(file);
  if (known) {
    retainedBytes -= known.bytes;
    decoded.delete(file);
  }
}
function forgetSummary(file) {
  const known = summaries.get(file);
  if (known) {
    summaryBytes -= known.bytes;
    summaries.delete(file);
  }
}
function immutableScope(target, { root, storage, sha256, identity } = {}) {
  if (typeof root !== "string") throw invalid("invalid immutable manifest root");
  target = path.resolve(target);
  storage = path.resolve(storage ?? path.join(root, ".cache/command-inputs"));
  const owner = path.dirname(target),
    name = path.basename(owner);
  if (
    !storage.startsWith(path.resolve(root) + path.sep) ||
    path.dirname(owner) !== storage ||
    path.basename(target) !== "command-inputs.json" ||
    !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(name) ||
    (identity &&
      (!/^[a-f0-9]{64}$/u.test(identity) || !name.startsWith("snapshot-" + identity.slice(0, 20) + "-"))) ||
    (sha256 && !/^[a-f0-9]{64}$/u.test(sha256))
  )
    throw invalid("invalid immutable manifest scope");
  return { target, root, storage, name };
}
export function readAcquisitionManifest(file, { root } = {}) {
  file = path.resolve(file);
  const initial = observe(file);
  if (!initial.s.isFile() || realpathSync(file) !== file) throw invalid("redirected acquisition head");
  const head = JSON.parse(readFileSync(file, "utf8"));
  if (observe(file).stamp !== initial.stamp) throw invalid("acquisition head changed while reading");
  if (!head || typeof head !== "object" || Array.isArray(head)) throw invalid("invalid acquisition head");
  if (head.abi !== "command-input-acquisition-reference/2") return head;
  if (
    typeof head.origin !== "string" ||
    (root && head.origin !== root) ||
    path.dirname(file) !== path.join(head.origin, ".cache/command-inputs") ||
    !/^[a-f0-9]{64}$/u.test(head.identity ?? "") ||
    !/^[a-f0-9]{64}$/u.test(head.sha256 ?? "") ||
    !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+\/command-inputs\.json$/u.test(head.manifest ?? "") ||
    !head.manifest.startsWith("snapshot-" + head.identity.slice(0, 20) + "-")
  )
    throw invalid("invalid acquisition manifest reference");
  return readImmutableCommandManifest(path.join(path.dirname(file), head.manifest), {
    root: head.origin,
    storage: path.dirname(file),
    sha256: head.sha256,
    identity: head.identity,
  });
}
/** Pruning and acquisition share authenticated decoding. A cached object is
 * privately branded, frozen and bounded; mutable caller objects never seed it. */
export function readImmutableCommandManifest(target, { root, storage, sha256, identity } = {}) {
  const scope = immutableScope(target, { root, storage, sha256, identity });
  target = scope.target;
  const { name } = scope;
  const before = observe(target);
  if (!before.s.isFile() || realpathSync(target) !== target) throw invalid("redirected acquisition manifest");
  const known = decoded.get(target);
  if (
    known &&
    known.stable &&
    (!sha256 || known.sha256 === sha256) &&
    (!identity || known.manifest.identity === identity) &&
    known.manifest.origin === root &&
    known.stamp === before.stamp &&
    stableTimestamp(before.s)
  ) {
    decoded.delete(target);
    decoded.set(target, known);
    return known.manifest;
  }
  forget(target);
  const bytes = readFileSync(target),
    after = observe(target);
  const actualDigest = digest(bytes);
  if ((sha256 && actualDigest !== sha256) || before.stamp !== after.stamp)
    throw invalid("acquisition manifest checksum changed");
  // Recent files cannot authorize metadata-only reuse. Re-read and hash their
  // bytes, but retain a private immutable decoding when those bytes are equal.
  const manifest =
    known?.sha256 === actualDigest &&
    known.manifest.origin === root &&
    (!identity || known.manifest.identity === identity)
      ? known.manifest
      : JSON.parse(bytes);
  if (
    manifest.abi !== "command-input-snapshot/1" ||
    !/^[a-f0-9]{64}$/u.test(manifest.identity ?? "") ||
    (identity && manifest.identity !== identity) ||
    !name.startsWith("snapshot-" + manifest.identity.slice(0, 20) + "-") ||
    !Array.isArray(manifest.files)
  )
    throw invalid("acquisition manifest identity changed");
  if (manifest.origin !== root) {
    const error = invalid("acquisition manifest identity changed");
    // An imported registered site can carry whole older generations. They
    // remain unusable as proof. Pruning may leave them untouched only when
    // their dependencies are entirely in that other registered site.
    const registered = (value) =>
      typeof value === "string" &&
      path.resolve(value) === value &&
      /\/\.cache\/registered-sites\/[a-f0-9]{24}$/u.test(value);
    if (
      !identity &&
      !sha256 &&
      registered(root) &&
      registered(manifest.origin) &&
      storage === path.join(root, ".cache/command-inputs") &&
      Array.isArray(manifest.bases) &&
      manifest.bases.every(
        (base) =>
          typeof base === "string" &&
          path.resolve(base) === base &&
          path.dirname(base) === path.join(manifest.origin, ".cache/command-inputs") &&
          /^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(path.basename(base)),
      )
    )
      error.foreignSnapshotOrigin = manifest.origin;
    throw error;
  }
  if (manifest !== known?.manifest) freeze(manifest);
  const stable = stableTimestamp(after.s);
  if ((Number(after.s.mode) & 0o222) === 0) {
    if (stable) proofs.set(manifest, { file: target, stamp: after.stamp });
    else proofs.delete(manifest);
    if (bytes.length <= 64 * 2 ** 20) {
      decoded.set(target, {
        manifest,
        sha256: actualDigest,
        stamp: after.stamp,
        stable,
        bytes: bytes.length,
      });
      retainedBytes += bytes.length;
      while (decoded.size > 4 || retainedBytes > 64 * 2 ** 20) forget(decoded.keys().next().value);
    }
  }
  return manifest;
}
/** Pruning needs owner/lease metadata for retained snapshots, not every file
 * witness. A separate small cache prevents full-manifest budget eviction from
 * forcing repeated decoding of all pinned roots. This is only an exact-inode,
 * byte-authenticated observation; retirement still reads the complete manifest
 * and archives every original file witness before deleting its generated tree. */
export function readImmutableCommandSummary(file, { root, storage } = {}) {
  const scope = immutableScope(file, { root, storage });
  file = scope.target;
  const before = observe(file),
    known = summaries.get(file);
  if (!before.s.isFile() || realpathSync(file) !== file) throw invalid("redirected acquisition manifest");
  if (
    known &&
    known.origin === root &&
    known.stamp === before.stamp &&
    (Number(before.s.mode) & 0o222) === 0 &&
    stableTimestamp(before.s)
  ) {
    summaries.delete(file);
    summaries.set(file, known);
    return known.summary;
  }
  forgetSummary(file);
  const manifest = readImmutableCommandManifest(file, { root, storage: scope.storage });
  const summary = freeze({
    abi: manifest.abi,
    origin: manifest.origin,
    identity: manifest.identity,
    acquiredAt: manifest.acquiredAt,
    bases: [...(manifest.bases ?? [])],
  });
  const after = observe(file),
    bytes = Buffer.byteLength(JSON.stringify(summary));
  if (acquisitionManifestMatches(manifest, file) && before.stamp === after.stamp && bytes <= 64 * 2 ** 10) {
    summaries.set(file, { summary, origin: root, stamp: after.stamp, bytes });
    summaryBytes += bytes;
    while (summaries.size > 256 || summaryBytes > 4 * 2 ** 20) forgetSummary(summaries.keys().next().value);
  }
  return summary;
}
/** Private byte-verified brand, not a caller-supplied "trusted" boolean. */
export function acquisitionManifestMatches(manifest, file) {
  const known = proofs.get(manifest);
  if (!known || known.file !== file) return false;
  try {
    const now = observe(file);
    return now.s.isFile() && known.stamp === now.stamp && stableTimestamp(now.s);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  }
}
/** The acquisition head, not the movable runtime/current alias, owns the
 * predecessor. Verification of another output may point current elsewhere.
 * Only privately authenticated immutable manifests can nominate a root. */
export function acquisitionManifestRoot(manifest) {
  const known = proofs.get(manifest);
  return known && acquisitionManifestMatches(manifest, known.file) ? path.dirname(known.file) : undefined;
}
