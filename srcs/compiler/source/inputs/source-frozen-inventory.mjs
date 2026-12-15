import path from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";
import { digest } from "../../storage/cache/native-digest.mjs";
import {
  readImmutableCommandManifest,
  acquisitionManifestRoot,
} from "../../command/inputs/command-acquisition-record.mjs";

const safe = (name) =>
  typeof name === "string" &&
  name !== "" &&
  !name.includes("\\") &&
  !path.posix.isAbsolute(name) &&
  path.posix.normalize(name) === name &&
  !name.split("/").some((part) => part === "." || part === "..");
/** Only the release's authenticated input receipt can authorize a flat lease.
 * Enumerate the manifest, not the filesystem: unrecorded files and live origin
 * fallbacks cannot enter historical-source admission. All admitted bytes are
 * checked, including collection configuration and canonical source locks. */
export async function frozenSourceInventory(root, scope, proof) {
  if (!proof || !proof.sha256 || !proof.identity || !proof.origin) throw Error("missing frozen source proof");
  const manifestPath = path.resolve(proof.manifest),
    storage = path.dirname(path.dirname(manifestPath));
  const manifest = readImmutableCommandManifest(manifestPath, {
    root: proof.origin,
    storage,
    sha256: proof.sha256,
    identity: proof.identity,
  });
  if (acquisitionManifestRoot(manifest) !== path.resolve(root))
    throw Error("unauthenticated frozen source root");
  const requested = path.relative(root, path.resolve(root, scope)).split(path.sep).join("/");
  if (!safe(requested) || !(requested === "docs" || requested.startsWith("docs/")))
    throw Error("source scope must be within docs/");
  const rows = new Map();
  for (const row of manifest.files) {
    if (!safe(row.name) || rows.has(row.name)) throw Error("invalid frozen source inventory path");
    rows.set(row.name, row);
  }
  const shared = manifest.sharedDirectories ?? [],
    bases = new Set(manifest.bases ?? []),
    baseRows = new Map();
  if (shared.some((name) => !safe(name))) throw Error("invalid frozen source lease");
  async function verify(row) {
    if (row.link !== undefined) throw Error(`source input contains authored symlink: ${row.name}`);
    const logical = path.join(root, row.name),
      physical = await realpath(logical),
      stat = await lstat(logical);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o222)
      throw Error(`source input is not immutable regular file: ${row.name}`);
    if (physical !== logical) {
      if (!shared.some((name) => row.name.startsWith(name + "/")))
        throw Error(`undeclared source lease: ${row.name}`);
      const owner = physical.slice(0, -row.name.length - 1);
      if (!bases.has(owner) || physical !== path.join(owner, row.name) || path.dirname(owner) !== storage)
        throw Error(`source lease escapes owned storage: ${row.name}`);
      if (!baseRows.has(owner)) {
        const prior = readImmutableCommandManifest(path.join(owner, "command-inputs.json"), {
          root: proof.origin,
          storage,
        });
        if (acquisitionManifestRoot(prior) !== owner) throw Error("unauthenticated frozen source base");
        baseRows.set(owner, new Map(prior.files.map((item) => [item.name, item])));
      }
      const prior = baseRows.get(owner).get(row.name);
      if (
        !prior ||
        prior.link !== undefined ||
        prior.hash !== row.hash ||
        prior.bytes !== row.bytes ||
        prior.mode !== row.mode
      )
        throw Error(`source lease witness mismatch: ${row.name}`);
    }
    const bytes = await readFile(logical);
    if (bytes.length !== row.bytes || digest(bytes) !== row.hash)
      throw Error(`frozen source checksum mismatch: ${row.name}`);
  }
  const directory = !rows.has(requested),
    lock = directory
      ? "config/source-locks/" + path.posix.relative("docs", requested)
      : "config/source-locks/" + path.posix.relative("docs", requested).replace(/\.md$/u, ".yaml");
  const selected = [...rows.values()].filter(
    (row) =>
      row.name === requested ||
      row.name.startsWith(requested + "/") ||
      row.name.startsWith("config/") ||
      row.name === "symbols.lock.json" ||
      row.name === "symbols.acceptance.json" ||
      (row.name.startsWith("docs/") &&
        /\/(?:collection|history)\.yaml$/u.test(row.name) &&
        requested.startsWith(path.posix.dirname(row.name) + "/")),
  );
  if (!selected.some((row) => row.name === requested || row.name.startsWith(requested + "/")))
    throw Error("source scope absent from frozen inventory");
  for (const row of selected) await verify(row);
  return {
    names: [...rows.keys()].filter((name) => name === requested || name.startsWith(requested + "/")),
    lockNames: [...rows.keys()].filter(
      (name) => (name === lock || name.startsWith(lock + "/")) && name.endsWith(".yaml"),
    ),
    directory,
  };
}
