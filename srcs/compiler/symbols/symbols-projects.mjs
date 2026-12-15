/** Read-only Git inventory. HEAD is diagnostic only; production consumers require the explicit lock. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readdir, realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { relativePath, revision, validateSymbolLock } from "./symbols-contract.mjs";
import { keyOf } from "../storage/content-identity.mjs";
import { cachePath } from "../storage/cache/cache-layout.mjs";
import { frozenCommandOrigin } from "../command/inputs/command-input-origin.mjs";
import { applyHostIndexRuntimeProjection } from "../index/host-index-runtime-projection.mjs";
import { discoverCollectionFiles, loadCollectionConfig } from "../../scripts/config-runtime.mjs";

import { classifySource } from "./providers/symbols-source-classification.mjs";
export { classifySource, SOURCE_CLASSIFICATION_ABI } from "./providers/symbols-source-classification.mjs";

const execute = promisify(execFile);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export async function git(repo, args) {
  const { stdout } = await execute("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout;
}

export async function repositoryPath(root, relative) {
  relativePath(relative);
  if (!relative.startsWith("PROJECTS/") || relative.startsWith("PROJECTS/bundles/"))
    throw Error("repository must be under PROJECTS/");
  // Rendering only consumes explicitly locked Git objects. Root/selection and
  // bindings are copied; the origin's current working files are never inputs.
  const origin = await frozenCommandOrigin(root);
  if (origin) return repositoryPath(origin, relative);
  const rootReal = await realpath(root);
  const projects = path.join(rootReal, "PROJECTS");
  if (!(await lstat(projects)).isDirectory()) throw Error("PROJECTS must be a real directory");
  const directory = path.join(rootReal, relative);
  const entry = await lstat(directory);
  if (!entry.isDirectory() && !entry.isSymbolicLink())
    throw Error(`not a repository directory or generated project link: ${relative}`);
  const resolved = await realpath(directory);
  const generated = cachePath(rootReal, "projects");
  if (
    !resolved.startsWith(projects + path.sep) &&
    !(entry.isSymbolicLink() && resolved.startsWith(generated + path.sep))
  )
    throw Error(`repository escapes PROJECTS and its owned project cache: ${relative}`);
  // git -C inside a non-repository directory otherwise silently uses the docs parent repo.
  const top = (await git(resolved, ["rev-parse", "--show-toplevel"])).trim();
  if ((await realpath(top)) !== resolved) throw Error(`not an independent repository: ${relative}`);
  return resolved;
}

export function parseTree(text) {
  return text
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(record);
      if (!match) throw Error("invalid Git tree record");
      const [, mode, type, oid, name] = match;
      relativePath(name, "Git path");
      return { mode, type, oid, path: name };
    })
    .sort((a, b) => order(a.path, b.path));
}

export async function inspectProject(root, id, project, { candidate = false, snapshot } = {}) {
  if (project.kind === "local") {
    const { localTreeInventory } = await import("./symbols-snapshot.mjs");
    const inventory = await localTreeInventory(root, project, { snapshot });
    if (!candidate && inventory.treeDigest !== project.treeDigest)
      throw Error(`${id}: local project tree digest differs from symbols lock`);
    const languages = {},
      unclassified = [];
    let dataFiles = 0;
    for (const file of inventory.files) {
      if (file.language) {
        const group = (languages[file.language] ??= { files: 0, examples: [] });
        group.files++;
        if (group.examples.length < 5) group.examples.push(file.path);
      } else if (file.kind === "data") dataFiles++;
      else unclassified.push(file.path);
    }
    return {
      id,
      kind: "local",
      root: project.root,
      treeDigest: inventory.treeDigest,
      tree: inventory.treeDigest,
      candidate,
      sourceInventory: keyOf(inventory.files),
      files: inventory.files.length,
      languages,
      dataFiles,
      unclassified,
      links: [],
      submodules: [],
    };
  }
  const directory = await repositoryPath(root, project.root);
  const ref = candidate ? "HEAD" : revision(project.revision);
  const commit = (await git(directory, ["rev-parse", "--verify", ref + "^{commit}"])).trim();
  if (!candidate && commit !== project.revision) throw Error(`${id}: revision is not an exact commit object`);
  const tree = (await git(directory, ["rev-parse", commit + "^{tree}"])).trim();
  const entries = parseTree(await git(directory, ["ls-tree", "-r", "-z", "--full-tree", commit]));
  const languages = {},
    unclassified = [],
    links = [],
    submodules = [];
  let dataFiles = 0;
  for (const entry of entries) {
    if (entry.type === "commit") {
      submodules.push({ path: entry.path, revision: entry.oid });
      continue;
    }
    if (entry.mode === "120000") {
      links.push(entry.path);
      continue;
    }
    const kind = classifySource(entry.path);
    if (kind.language) {
      const group = (languages[kind.language] ??= { files: 0, examples: [] });
      group.files++;
      if (group.examples.length < 5) group.examples.push(entry.path);
    } else if (kind.kind === "data") dataFiles++;
    else unclassified.push(entry.path);
  }
  return {
    id,
    root: project.root,
    revision: commit,
    tree,
    candidate,
    sourceInventory: keyOf(entries),
    files: entries.length,
    languages,
    dataFiles,
    unclassified,
    links,
    submodules,
  };
}

export async function readSymbolLock(
  root,
  { hostRuntime = process.env.AIRI_COMMAND_INDEX_HOST_RUNTIME !== "logical", snapshot } = {},
) {
  const read = snapshot ? async (file) => (await snapshot.capture(file, true)).bytes : readFile;
  let bytes;
  try {
    bytes = await read(path.join(root, "symbols.lock.json"));
  } catch (error) {
    if (error.code === "ENOENT")
      throw Error(
        "[symbols] missing symbols.lock.json; choose exact project revisions and document bindings first (symbol-check --inventory is read-only)",
        { cause: error },
      );
    throw error;
  }
  const lock = validateSymbolLock(JSON.parse(bytes));
  return hostRuntime ? applyHostIndexRuntimeProjection(root, lock, bytes, { read }) : lock;
}

export async function inventoryProjects(root) {
  const result = [],
    seen = new Set();
  const replacements = new Map();
  const visit = (dependencies) => {
    for (const dependency of dependencies ?? []) {
      if (dependency.mount && dependency.historicallyEquivalent === false) {
        const replacement = {
          originalGitlink: revision(dependency.gitlink),
          substitute: relativePath(dependency.path),
          substituteRevision: revision(dependency.revision),
          reason: dependency.reason,
          historicallyEquivalent: false,
        };
        if (!replacement.reason?.trim()) throw Error("public substitute needs an explicit reason");
        const prior = replacements.get(dependency.mount);
        if (prior && JSON.stringify(prior) !== JSON.stringify(replacement))
          throw Error(`conflicting public substitute for ${dependency.mount}`);
        replacements.set(dependency.mount, replacement);
      }
      visit(dependency.dependencies);
    }
  };
  for (const directory of discoverCollectionFiles(root)) {
    const config = loadCollectionConfig(directory, root);
    for (const project of config.projectSources ?? []) visit(project.dependencies);
  }
  async function walk(id, lockedRevision) {
    if (seen.has(id)) return;
    seen.add(id);
    const replacement = replacements.get(id);
    if (replacement && replacement.originalGitlink !== lockedRevision)
      throw Error(`${id}: configured public substitute does not match the frozen gitlink`);
    const project = { root: `PROJECTS/${id}`, revision: replacement?.substituteRevision ?? lockedRevision };
    try {
      const info = await inspectProject(root, id, project, { candidate: !lockedRevision });
      result.push(replacement ? { ...info, replacement } : info);
      for (const submodule of info.submodules) await walk(`${id}/${submodule.path}`, submodule.revision);
    } catch (error) {
      result.push({ id, root: project.root, error: error.message });
    }
  }
  for (const entry of (await readdir(path.join(root, "PROJECTS"), { withFileTypes: true })).sort((a, b) =>
    order(a.name, b.name),
  )) {
    if (entry.name === "bundles" || entry.name.startsWith(".")) continue;
    if (entry.name === "index-resources") {
      if (!entry.isDirectory()) throw Error("PROJECTS/index-resources must be a real view directory");
      for (const resource of (
        await readdir(path.join(root, "PROJECTS/index-resources"), {
          withFileTypes: true,
        })
      ).sort((a, b) => order(a.name, b.name))) {
        if (!resource.name.startsWith(".") && resource.isSymbolicLink())
          await walk(`index-resources/${resource.name}`);
      }
      continue;
    }
    if (entry.isDirectory() || entry.isSymbolicLink()) await walk(entry.name);
  }
  return { version: 1, kind: "inventory-only-not-a-version-lock", projects: result };
}
