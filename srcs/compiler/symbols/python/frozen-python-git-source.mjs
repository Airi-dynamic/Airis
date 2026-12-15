/** Byte-exact selected Python SDK source, not a checkout or a whole-repository snapshot. */
import path from "node:path";
import { createHash } from "node:crypto";
import { readFile, mkdir, mkdtemp, rename, realpath, lstat, chmod, readdir } from "node:fs/promises";
import { git, repositoryPath, parseTree } from "../symbols-projects.mjs";
import { gitBlobs } from "../symbols-snapshot.mjs";
import { relativePath, revision as validateRevision } from "../symbols-contract.mjs";
import { atomicWrite, digest, keyOf } from "../../storage/store.mjs";
import { toolchainInventory } from "../symbols-toolchain.mjs";
import { removePrivateTree } from "../../command/host/private-snapshot-tree.mjs";

/** The frozen asset names this projection by `projection`; keep the identity
 * derivation byte-identical so a regenerated tree lands where the declared
 * root expects and the recorded inventory digest still identifies it. */
export async function frozenPythonGitSource({ root, cache, repository, revision, modulePath = "" }) {
  relativePath(repository, "Python SDK repository");
  validateRevision(revision);
  if (modulePath) relativePath(modulePath, "Python SDK module path");
  const repositoryReal = await repositoryPath(root, repository);
  if ((await git(repositoryReal, ["rev-parse", "--verify", revision + "^{commit}"])).trim() !== revision)
    throw Error("Python SDK requires the exact frozen commit");
  const tree = parseTree(await git(repositoryReal, ["ls-tree", "-r", "-z", revision]));
  const prefix = modulePath ? modulePath + "/" : "";
  const selected = tree.filter(
    (entry) =>
      entry.path.startsWith(prefix) &&
      (/\.pyi?$/u.test(entry.path) || path.posix.basename(entry.path) === "py.typed"),
  );
  if (!selected.length || selected.length > 50000)
    throw Error("empty or excessive Python SDK source projection");
  for (const entry of selected) {
    relativePath(entry.path);
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))
      throw Error("selected Python SDK source cannot be a symlink or gitlink: " + entry.path);
  }
  // Unselected repository links (e.g. .dockerignore) are not followed or delivered.
  const identity = keyOf(
    "frozen-python-git-source/1",
    repository,
    revision,
    modulePath,
    selected.map((entry) => ({ path: entry.path, mode: entry.mode, oid: entry.oid })),
  );
  const storage = path.join(path.resolve(cache), "python-git-sources");
  await mkdir(storage, { recursive: true });
  if ((await realpath(storage)) !== storage) throw Error("redirected Python SDK cache");
  const destination = path.join(storage, identity),
    sourceRoot = path.join(destination, "files");
  try {
    const existing = JSON.parse(await readFile(path.join(destination, "receipt.json")));
    if (
      existing.identity !== identity ||
      existing.repository !== repository ||
      existing.revision !== revision ||
      existing.modulePath !== modulePath
    )
      throw Error("Python SDK projection receipt identity mismatch");
    const inventory = await toolchainInventory(sourceRoot);
    if (inventory.digest !== existing.inventoryDigest)
      throw Error("Python SDK projection is corrupt; preserve it for investigation");
    if (inventory.files.length !== selected.length)
      throw Error("Python SDK projection source selection differs from Git");
    const actual = new Map(inventory.files.map((file) => [file.path, file]));
    for (const entry of selected) {
      const name = entry.path.slice(prefix.length),
        file = actual.get(name);
      if (!file?.sha256 || file.executable !== (entry.mode === "100755"))
        throw Error("Python SDK projection mode/path differs from Git");
      const bytes = await readFile(path.join(sourceRoot, name));
      const oid = createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex");
      if (oid !== entry.oid || digest(bytes) !== file.sha256)
        throw Error("Python SDK projection bytes differ from exact Git blob; preserve it for investigation");
    }
    return { ...existing, root: sourceRoot, reused: true, inventory };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (
      await lstat(destination).catch((failure) =>
        failure.code === "ENOENT" ? null : Promise.reject(failure),
      )
    )
      throw Error("incomplete Python SDK projection; preserve it for investigation", { cause: error });
  }
  const staging = await mkdtemp(path.join(storage, "capture-"));
  let committed = false;
  try {
    const files = path.join(staging, "files");
    await mkdir(files);
    const entries = [];
    for await (const { entry, bytes } of gitBlobs(repositoryReal, selected)) {
      const name = entry.path.slice(prefix.length);
      relativePath(name);
      const target = path.join(files, name);
      await atomicWrite(target, bytes);
      await chmod(target, entry.mode === "100755" ? 0o555 : 0o444);
      entries.push({
        path: name,
        gitObject: entry.oid,
        sha256: digest(bytes),
        bytes: bytes.length,
        mode: entry.mode,
      });
    }
    const inventory = await toolchainInventory(files);
    const receipt = {
      kind: "frozen-python-git-source/1",
      identity,
      repository,
      revision,
      modulePath,
      treeDigest: keyOf(tree),
      inventoryDigest: inventory.digest,
      files: entries.sort((a, b) => a.path.localeCompare(b.path)),
      boundary:
        "Exact selected .py/.pyi/py.typed Git blobs only; no unselected symlink traversal, installation, generated stub or dependency version substitution.",
    };
    await atomicWrite(path.join(staging, "receipt.json"), Buffer.from(JSON.stringify(receipt) + "\n"));
    async function seal(directory) {
      for (const entry of await readdir(directory, { withFileTypes: true }))
        if (entry.isDirectory()) await seal(path.join(directory, entry.name));
      await chmod(directory, 0o555);
    }
    await seal(files);
    await rename(staging, destination);
    committed = true;
    return { ...receipt, root: sourceRoot, reused: false, inventory: { ...inventory, root: sourceRoot } };
  } finally {
    if (!committed) await removePrivateTree(staging);
  }
}
