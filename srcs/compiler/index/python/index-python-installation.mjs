/** The exact CPython release used by the formal Python readers, with host
 * distributions from python-build-standalone's immutable 20260929 release. */
import path from "node:path";
import { prepareNpmInstallation } from "../runtime/index-npm-installation.mjs";
import { installRuntimeArchive, runtimeArchiveDirectory } from "../index-runtime-archive.mjs";
import { frozenCommandOrigin } from "../../command/inputs/command-input-origin.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import recipe from "../../../../config/python-runtime.json" with { type: "json" };

function pythonArchive() {
  const { version, release, targets } = recipe;
  const [target, sha256] = targets[`${process.platform}-${process.arch}`] ?? [];
  if (!target) return null;
  const name = `cpython-${version}+${release}-${target}-install_only_stripped.tar.gz`;
  const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${release}/${name}`;
  return { name, url, sha256, strip: 1, required: ["bin/python3.11", "lib/python3.11/os.py"] };
}

function frozenPythonInventory(manifest, specification) {
  if (
    !specification ||
    !manifest?.sources?.some(
      ({ url, sha256 }) => url === specification.url && sha256 === specification.sha256,
    )
  )
    return null;
  const expected = manifest.roots?.find(({ root }) => root === runtimeArchiveDirectory(specification));
  if (expected && keyOf(expected.files) !== expected.digest)
    throw Error("invalid frozen CPython inventory: " + expected.root);
  return expected ?? null;
}

export async function preparePythonRuntime(root, options = {}) {
  const specification = pythonArchive();
  if (!specification) throw Error(`CPython ${recipe.version} has no declared host distribution`);
  // Repairing the index interpreter replaces its directory. Publication
  // must retain its own interpreter and venv throughout an upload.
  if (options.runtimeScope) specification.runtimeScope = options.runtimeScope;
  root = (await frozenCommandOrigin(root)) ?? root;
  const python = await installRuntimeArchive(root, specification, options);
  return {
    directory: python,
    command: path.join(python, "bin/python3.11"),
    source: { url: specification.url, sha256: specification.sha256 },
  };
}

/** Repair only the managed archive named by the already authenticated
 * manifest. A user's interpreter and a different archive remain untouched. */
export async function restoreFrozenPythonRuntime(root, manifest, changedRoot, { signal } = {}) {
  const expected = frozenPythonInventory(manifest, pythonArchive());
  if (
    !expected ||
    (changedRoot !== undefined &&
      expected.root !== changedRoot &&
      !changedRoot.startsWith(expected.root + path.sep))
  )
    return false;
  await preparePythonRuntime(root, { signal, expectedDigest: expected.digest });
  return true;
}

export async function preparePythonInstallation(root, manifest, { signal, previousManifest } = {}) {
  const source = manifest.sources.find(
    (row) => row.url === "https://registry.npmjs.org/basedpyright/-/basedpyright-1.31.0.tgz",
  );
  if (!source) return null;
  const service = await prepareNpmInstallation(
    root,
    { name: "basedpyright", version: "1.31.0", source, command: "langserver.index.js" },
    { signal },
  );
  const expected = frozenPythonInventory(previousManifest ?? manifest, pythonArchive());
  // Before sealing a new host projection, recover old bytecode pollution from
  // its last frozen inventory. An unsealed directory starts from the archive.
  const runtime = await preparePythonRuntime(root, {
    signal,
    expectedDigest: expected?.digest,
    restore: !expected,
  });
  const python = runtime.directory;
  const replacements = [];
  for (const row of manifest.roots) {
    if (row.files.some((file) => file.path === "bin/python3.11"))
      replacements.push({ from: row.root, to: python });
    else if (row.files.some((file) => file.path === "bin/node"))
      replacements.push({ from: row.root, to: service.node.directory });
    else if (row.files.some((file) => file.path === "langserver.index.js"))
      replacements.push({ from: row.root, to: service.packageRoot });
    else if (row.files.some((file) => file.path === "node_modules/basedpyright/langserver.index.js"))
      replacements.push({ from: row.root, to: service.directory });
  }
  return {
    command: service.command,
    replacements,
    sources: [...manifest.sources, runtime.source],
    python: runtime.command,
  };
}
