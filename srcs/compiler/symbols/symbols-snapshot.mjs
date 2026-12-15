/** Frozen Git inputs, including gitlinks, without checking out or altering the user's worktree. */
import { spawn } from "node:child_process";
import { readFile, mkdir, lstat, chmod, readdir, realpath, mkdtemp, rename } from "node:fs/promises";
import path from "node:path";
import { canonical, digest, keyOf } from "../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../storage/storage-access.mjs";
import { sourceInputReader } from "../source/metadata/source-input-archive.mjs";
import {
  bandwidthWorkers,
  compilerResources,
  ioConcurrency,
  mapPool,
} from "../execution/execution-access.mjs";
import { git, repositoryPath, parseTree, classifySource } from "./symbols-projects.mjs";
import { relativePath, revision, hash } from "./symbols-contract.mjs";
import { removePrivateTree } from "../command/host/private-snapshot-tree.mjs";

import { captureLocalSnapshot } from "./symbols-local-snapshot.mjs";
import {
  SOURCE_CLASSIFICATION_ABI,
  PREVIOUS_SOURCE_CLASSIFICATION_ABI,
  sourceClassificationAbiForPaths,
  opaqueSnapshotAsset as opaqueAsset,
} from "./providers/symbols-source-classification.mjs";
export { captureLocalSnapshot, localTreeDigest, localTreeInventory } from "./symbols-local-snapshot.mjs";

const MAX_BLOB = 64 * 1024 * 1024;
const workspaceFileConcurrency = (count) =>
  // Allow a source-sized buffer and a replacement write per active leaf.
  Math.min(
    bandwidthWorkers(count),
    ioConcurrency(count),
    Math.max(1, Math.floor(compilerResources().memoryBytes / (2 * MAX_BLOB))),
  );
/** One cat-file process, bounded byte buffers, no process per source file. */
export async function* gitBlobs(repository, entries) {
  const child = spawn("git", ["-C", repository, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (part) => {
    stderr = (stderr + part).slice(-8192);
  });
  let processError;
  child.on("error", (error) => {
    processError = error;
  });
  const exit = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  const iterator = child.stdout[Symbol.asyncIterator]();
  let chunk = Buffer.alloc(0),
    offset = 0;
  async function take(count) {
    const result = Buffer.alloc(count);
    let filled = 0;
    while (filled < count) {
      if (offset === chunk.length) {
        const next = await iterator.next();
        if (next.done) throw processError ?? Error(`truncated git object stream: ${stderr}`);
        chunk = next.value;
        offset = 0;
      }
      const size = Math.min(count - filled, chunk.length - offset);
      chunk.copy(result, filled, offset, offset + size);
      offset += size;
      filled += size;
    }
    return result;
  }
  try {
    for (const entry of entries) {
      child.stdin.write(entry.oid + "\n");
      let header = "";
      while (!header.endsWith("\n")) {
        if (header.length > 160) throw Error("oversized Git object header");
        header += (await take(1)).toString("ascii");
      }
      const match = /^([a-f0-9]+) blob (\d+)\n$/.exec(header);
      if (!match || match[1] !== entry.oid) throw Error(`missing/unexpected Git object ${entry.path}`);
      const size = Number(match[2]);
      if (!Number.isSafeInteger(size) || size > MAX_BLOB)
        throw Error(`Git object exceeds snapshot budget: ${entry.path}`);
      const bytes = await take(size);
      if ((await take(1))[0] !== 10) throw Error("malformed Git object boundary");
      yield { entry, bytes };
    }
    child.stdin.end();
    if (offset !== chunk.length || !(await iterator.next()).done)
      throw Error("unexpected trailing Git objects");
    if ((await exit) !== 0) throw Error(`git cat-file failed: ${stderr}`);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
}

export async function captureGitSnapshot({
  root,
  cache,
  id,
  project,
  frozenHeaderDirectory = process.env.AIRI_DOCS_FROZEN_HEADERS,
}) {
  if (project.kind !== "local" && process.env.AIRI_COMMAND_SEMANTIC_ADMISSION === "configured") {
    const { ensureConfiguredProjectSources } =
      await import("../source/inputs/project-source-preparation.mjs");
    await ensureConfiguredProjectSources(root, id, project);
  }
  const generated = project.configuration?.generatedSourceAsset;
  if (generated !== undefined) {
    if (project.kind === "local") throw Error("generated Go inputs require an exact Git snapshot");
    const { generatedSourceAsset: _generated, ...configuration } = project.configuration;
    const base = await captureGitSnapshot({
      root,
      cache,
      id,
      project: { ...project, configuration },
      frozenHeaderDirectory,
    });
    const { captureGeneratedGoSnapshot } = await import("./go/symbols-generated-go-snapshot.mjs");
    return captureGeneratedGoSnapshot({
      root,
      cache,
      base,
      reference: generated,
      sourceArchive: project.configuration?.sourceArchive,
    });
  }
  if (project.kind === "local") return captureLocalSnapshot({ root, cache, id, project });
  revision(project.revision);
  const replacements = project.configuration?.submoduleReplacements ?? {};
  const dependencyBlobs = project.configuration?.dependencyBlobs ?? [];
  const opaqueBuildInputs = project.configuration?.opaqueBuildInputs ?? [];
  const excludedGitSymlinks = project.configuration?.excludedGitSymlinks;
  if (excludedGitSymlinks !== undefined) {
    if (
      !Array.isArray(excludedGitSymlinks) ||
      new Set(excludedGitSymlinks).size !== excludedGitSymlinks.length
    )
      throw Error("excludedGitSymlinks must be an exact path list without duplicates");
    for (const name of excludedGitSymlinks) relativePath(name, "excluded Git symbolic link");
  }
  const excludedLinks = new Set(excludedGitSymlinks);
  for (const name of project.configuration?.sourceFiles ?? [])
    if (excludedLinks.has(name))
      throw Error(`excluded Git symbolic link is requested for source delivery: ${name}`);
  if (!Array.isArray(dependencyBlobs)) throw Error("dependencyBlobs must be an exact list");
  if (!Array.isArray(opaqueBuildInputs) || new Set(opaqueBuildInputs).size !== opaqueBuildInputs.length)
    throw Error("opaqueBuildInputs must be an exact list without duplicates");
  for (const name of opaqueBuildInputs) {
    relativePath(name, "opaque build input");
    if (!opaqueAsset(name)) throw Error(`opaque build input is not an opaque asset: ${name}`);
  }
  const opaqueBuildInputSet = new Set(opaqueBuildInputs);
  const mounts = new Set();
  for (const item of dependencyBlobs) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).some(
        (name) => !["repository", "revision", "mount", "paths", "origin", "reason"].includes(name),
      )
    )
      throw Error("invalid frozen dependency blob declaration");
    relativePath(item.repository, "dependency repository");
    revision(item.revision);
    relativePath(item.mount, "dependency mount");
    if (
      mounts.has(item.mount) ||
      !Array.isArray(item.paths) ||
      !item.paths.length ||
      new Set(item.paths).size !== item.paths.length
    )
      throw Error("duplicate dependency mount or empty/duplicate blob list");
    mounts.add(item.mount);
    for (const name of item.paths) relativePath(name, "dependency blob");
    if (
      typeof item.origin !== "string" ||
      !/^https:\/\/[^\s]+$/.test(item.origin) ||
      typeof item.reason !== "string" ||
      !item.reason.trim()
    )
      throw Error("frozen dependency requires origin and audit reason");
  }
  if (!replacements || typeof replacements !== "object" || Array.isArray(replacements))
    throw Error("submoduleReplacements must be an exact path map");
  for (const [name, item] of Object.entries(replacements)) {
    relativePath(name, "submodule replacement path");
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw Error(`invalid submodule replacement: ${name}`);
    for (const field of Object.keys(item))
      if (!["source", "expected", "revision", "origin", "reason"].includes(field))
        throw Error(`unknown submodule replacement field: ${field}`);
    relativePath(item.source, "submodule replacement source");
    if (!item.source.startsWith("PROJECTS/") || item.source.startsWith("PROJECTS/bundles/"))
      throw Error("submodule replacement source must be a project repository");
    revision(item.expected);
    revision(item.revision);
    if (typeof item.origin !== "string" || !/^https:\/\/[^\s]+$/.test(item.origin))
      throw Error(`submodule replacement needs an upstream HTTPS origin: ${name}`);
    if (typeof item.reason !== "string" || !item.reason.trim())
      throw Error(`submodule replacement needs an auditable reason: ${name}`);
  }
  const store = new ContentStore(cache);
  const sourceBytes = sourceInputReader({ root, store, archive: project.configuration?.sourceArchive });
  const frozenHeaders = project.configuration?.frozenHeaders;
  let installed = [];
  if (frozenHeaders !== undefined) {
    relativePath(frozenHeaders.path, "frozen header manifest");
    if (!frozenHeaders.path.startsWith("assets/symbol-dependencies/"))
      throw Error("frozen header manifest must be a versioned asset");
    hash(frozenHeaders.sha256);
    const bytes = await readFile(path.join(root, frozenHeaders.path));
    if (digest(bytes) !== frozenHeaders.sha256) throw Error("frozen header manifest digest mismatch");
    const manifest = JSON.parse(bytes);
    if (
      manifest.kind !== "clangd-frozen-headers/1" ||
      !Array.isArray(manifest.files) ||
      !manifest.files.length
    )
      throw Error("invalid frozen header manifest");
    if (
      frozenHeaderDirectory !== undefined &&
      (typeof frozenHeaderDirectory !== "string" ||
        !path.isAbsolute(frozenHeaderDirectory) ||
        path.resolve(frozenHeaderDirectory) !== frozenHeaderDirectory ||
        (await realpath(frozenHeaderDirectory)) !== frozenHeaderDirectory ||
        !(await lstat(frozenHeaderDirectory)).isDirectory())
    )
      throw Error("frozen header directory must be an exact non-symlink directory");
    const names = new Set(),
      paths = new Set();
    for (const item of manifest.files) {
      relativePath(item.file, "frozen header path");
      hash(item.sha256);
      if (
        !item.file.startsWith(".toolchain/include/") ||
        !path.isAbsolute(item.source) ||
        names.has(item.file) ||
        paths.has(item.source)
      )
        throw Error("unsafe or duplicate frozen header");
      names.add(item.file);
      paths.add(item.source);
    }
    // Resolve independent headers within the same byte allowance as snapshot
    // materialization. Preserve manifest order for the subsequent Git merge.
    installed = await mapPool(
      manifest.files,
      workspaceFileConcurrency(manifest.files.length),
      async (item) => {
        // Host resource resolution changes availability, never the logical
        // source name or byte contract in the accepted snapshot. An explicit
        // rebuilt directory has no fallback to stale installed headers.
        const actual =
          frozenHeaderDirectory === undefined
            ? item.source
            : path.join(frozenHeaderDirectory, item.file.slice(".toolchain/include/".length));
        let content;
        if (frozenHeaderDirectory === undefined && project.configuration?.sourceArchive) {
          content = await sourceBytes(item.sha256);
          if (!content) throw Error("frozen header is missing from declared source inputs: " + item.file);
        } else {
          if (
            !(await lstat(actual)).isFile() ||
            (frozenHeaderDirectory !== undefined && (await realpath(actual)) !== actual)
          )
            throw Error("unsafe frozen header resource");
          content = await readFile(actual);
        }
        if (content.length > MAX_BLOB || digest(content) !== item.sha256)
          throw Error(`installed header differs from locked compiler input: ${item.source}`);
        return { ...item, bytes: content };
      },
    );
  }
  // Equal Git bytes can produce different provider coverage after classification changes.
  const snapshotKey = (classification) =>
    keyOf(
      "navigation-git-snapshot/6",
      classification,
      id,
      project.root,
      project.revision,
      replacements,
      [...dependencyBlobs].sort((a, b) => a.mount.localeCompare(b.mount)),
      [...opaqueBuildInputs].sort(),
      ...(frozenHeaders ? [frozenHeaders] : []),
      ...(excludedLinks.size ? [{ excludedGitSymlinks: [...excludedLinks].sort() }] : []),
    );
  const receipt = (key) => path.join(cache, "snapshots", key + ".json");
  async function cached(candidateKey) {
    const old = JSON.parse(await readFile(receipt(candidateKey), "utf8"));
    const bytes = old.digest && (await store.get(old.digest));
    if (!bytes) return null;
    const snapshot = JSON.parse(bytes);
    if (
      snapshot.key !== candidateKey ||
      snapshot.version !== 1 ||
      snapshot.project !== id ||
      snapshot.revision !== project.revision ||
      !snapshot.files ||
      typeof snapshot.files !== "object" ||
      !Array.isArray(snapshot.opaque)
    )
      return null;
    const entries = Object.values(snapshot.files);
    // Keep only the verdict per read. The versioned receipt still needs the
    // authenticated bytes of every referenced source, even on a hot hit.
    const available = await mapPool(entries, workspaceFileConcurrency(entries.length), async (file) =>
      Boolean(await store.get(file.hash)),
    );
    if (available.includes(false)) return null;
    return { ...snapshot, digest: old.digest, reused: true };
  }
  for (const abi of [PREVIOUS_SOURCE_CLASSIFICATION_ABI, SOURCE_CLASSIFICATION_ABI]) {
    try {
      const hit = await cached(snapshotKey(abi));
      if (hit && sourceClassificationAbiForPaths(Object.keys(hit.files)) === abi) return hit;
    } catch (error) {
      if (error.code && error.code !== "ENOENT") throw error;
    }
  }
  // Receipts preceding Bazel classification can be promoted if their entire
  // inventory already has the right roles. Otherwise capture the Git tree.
  if (!frozenHeaders && !opaqueBuildInputs.length) {
    const previous = snapshotKey("source-classification/2");
    try {
      const hit = await cached(previous);
      if (
        hit &&
        Object.entries(hit.files).every(([name, file]) => {
          const role = classifySource(name);
          return (
            canonical(role) ===
              canonical(file.language ? { language: file.language } : { kind: file.kind }) &&
            !opaqueAsset(name)
          );
        }) &&
        hit.opaque.every((item) => opaqueAsset(item.path))
      ) {
        const key = snapshotKey(sourceClassificationAbiForPaths(Object.keys(hit.files)));
        const { digest: _previousDigest, reused: _reused, ...frozen } = hit;
        const migrated = { ...frozen, key };
        const address = await store.put(canonical(migrated));
        await atomicWrite(receipt(key), canonical({ digest: address }));
        return { ...migrated, digest: address, reused: true };
      }
    } catch (error) {
      if (error.code && error.code !== "ENOENT") throw error;
    }
  }
  const files = Object.create(null),
    repositories = [],
    opaque = [],
    capturedOpaqueBuildInputs = new Set(),
    actualReplacements = [],
    usedReplacements = new Set(),
    active = new Set();
  async function capture(repositoryRoot, commit, prefix = "") {
    const repository = await repositoryPath(root, repositoryRoot);
    const actual = (await git(repository, ["rev-parse", "--verify", commit + "^{commit}"])).trim();
    if (actual !== commit) throw Error("snapshot requires the exact commit object");
    const cycle = `${repository}:${commit}`;
    if (active.has(cycle)) throw Error("recursive Git submodule dependency");
    active.add(cycle);
    const tree = parseTree(await git(repository, ["ls-tree", "-r", "-z", commit]));
    repositories.push({ root: repositoryRoot, revision: commit, prefix, tree: keyOf(tree) });
    const blobs = [];
    if (!prefix && excludedLinks.size) {
      const links = new Set(tree.filter((entry) => entry.mode === "120000").map((entry) => entry.path));
      for (const name of excludedLinks)
        if (!links.has(name))
          throw Error(`excluded Git symbolic link does not match the frozen tree: ${name}`);
    }
    for (const entry of tree.filter((e) => e.type === "blob")) {
      const name = prefix + entry.path;
      relativePath(name);
      if (!prefix && excludedLinks.has(name)) continue;
      if (entry.mode === "120000")
        throw Error(`symbolic link requires an explicit frozen dependency mapping: ${name}`);
      if (opaqueAsset(name) && !opaqueBuildInputSet.has(name))
        opaque.push({ path: name, gitObject: entry.oid, mode: entry.mode });
      else blobs.push(entry);
    }
    for await (const { entry, bytes: input } of gitBlobs(repository, blobs)) {
      const name = prefix + entry.path;
      relativePath(name);
      let bytes = input;
      const lfs =
        /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)\n?$/.exec(
          input.length < 1024 ? input.toString("utf8") : "",
        );
      if (lfs) {
        const lfsRoot = (await git(repository, ["rev-parse", "--git-path", "lfs/objects"])).trim();
        const file = path.resolve(repository, lfsRoot, lfs[1].slice(0, 2), lfs[1].slice(2, 4), lfs[1]);
        if (Number(lfs[2]) > MAX_BLOB) throw Error(`LFS object exceeds snapshot budget: ${name}`);
        bytes = await readFile(file);
        if (digest(bytes) !== lfs[1] || bytes.length !== Number(lfs[2]))
          throw Error(`missing/corrupt frozen LFS object: ${name}`);
      }
      files[name] = {
        hash: await store.put(bytes),
        bytes: bytes.length,
        mode: entry.mode,
        role: prefix ? "dependency" : "project",
        ...classifySource(name),
      };
      if (opaqueBuildInputSet.has(name)) capturedOpaqueBuildInputs.add(name);
    }
    for (const entry of tree.filter((e) => e.type === "commit")) {
      const name = prefix + entry.path,
        replacement = replacements[name];
      if (replacement) {
        if (replacement.expected !== entry.oid)
          throw Error(`submodule replacement ${name} contradicts the historical gitlink`);
        usedReplacements.add(name);
        actualReplacements.push({
          path: name,
          expected: entry.oid,
          revision: replacement.revision,
          origin: replacement.origin,
          reason: replacement.reason,
        });
        await capture(replacement.source, replacement.revision, name + "/");
      } else await capture(`${repositoryRoot}/${entry.path}`, entry.oid, name + "/");
    }
    active.delete(cycle);
  }
  await capture(project.root, project.revision);
  for (const name of opaqueBuildInputs)
    if (!capturedOpaqueBuildInputs.has(name))
      throw Error(`opaque build input does not match a frozen Git blob: ${name}`);
  const externalDependencies = [];
  for (const item of [...dependencyBlobs].sort((a, b) => a.mount.localeCompare(b.mount))) {
    const repository = await repositoryPath(root, item.repository);
    const actual = (await git(repository, ["rev-parse", "--verify", item.revision + "^{commit}"])).trim();
    if (actual !== item.revision) throw Error(`not an exact dependency commit: ${item.repository}`);
    const tree = new Map(
      parseTree(await git(repository, ["ls-tree", "-r", "-z", item.revision])).map((entry) => [
        entry.path,
        entry,
      ]),
    );
    const entries = item.paths
      .map((name) => {
        const entry = tree.get(name);
        if (entry?.type !== "blob" || entry.mode === "120000")
          throw Error(`missing/non-blob frozen dependency path: ${item.repository}@${item.revision}:${name}`);
        return entry;
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    for await (const { entry, bytes } of gitBlobs(repository, entries)) {
      const name = `${item.mount}/${entry.path}`;
      if (Object.hasOwn(files, name))
        throw Error(`frozen dependency path collides with project input: ${name}`);
      if (
        /^version https:\/\/git-lfs.github.com\/spec\/v1\n/.test(
          bytes.toString("utf8", 0, Math.min(bytes.length, 100)),
        )
      )
        throw Error(`dependency LFS blob needs its own verified input binding: ${name}`);
      files[name] = {
        hash: await store.put(bytes),
        bytes: bytes.length,
        mode: entry.mode,
        role: "dependency",
        ...classifySource(name),
      };
    }
    externalDependencies.push({
      repository: item.repository,
      revision: item.revision,
      mount: item.mount,
      paths: [...item.paths].sort(),
      origin: item.origin,
      reason: item.reason,
    });
  }
  for (const name of Object.keys(replacements))
    if (!usedReplacements.has(name))
      throw Error(`submodule replacement does not match a historical gitlink: ${name}`);
  const externalLocations = {};
  for (const item of installed) {
    if (Object.hasOwn(files, item.file))
      throw Error(`frozen header collides with project input: ${item.file}`);
    files[item.file] = {
      hash: await store.put(item.bytes),
      bytes: item.bytes.length,
      mode: "100644",
      role: "dependency",
      ...classifySource(item.file),
    };
    externalLocations[item.source] = item.file;
  }
  const key = snapshotKey(sourceClassificationAbiForPaths(Object.keys(files)));
  const snapshot = {
    version: 1,
    key,
    project: id,
    revision: project.revision,
    files,
    repositories,
    opaque: opaque.sort((a, b) => a.path.localeCompare(b.path)),
    replacements: actualReplacements.sort((a, b) => a.path.localeCompare(b.path)),
    externalDependencies,
    ...(frozenHeaders ? { frozenHeaders, externalLocations } : {}),
  };
  const address = await store.put(canonical(snapshot));
  await atomicWrite(receipt(key), canonical({ digest: address }));
  return { ...snapshot, digest: address, reused: false };
}

export async function materializeSnapshot(snapshot, cache) {
  const parent = path.join(cache, "workspaces");
  await mkdir(parent, { recursive: true });
  if ((await realpath(parent)) !== path.join(await realpath(cache), "workspaces"))
    throw Error("snapshot workspace parent is a symbolic link");
  const directory = path.join(cache, "workspaces", snapshot.digest);
  let fresh = false;
  try {
    if (!(await lstat(directory)).isDirectory()) throw Error("unsafe owned snapshot directory");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fresh = true;
  }
  async function audit(dir, prefix = "") {
    if (!(await lstat(dir)).isDirectory()) throw Error("unsafe owned snapshot directory");
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) await audit(path.join(dir, entry.name), name + "/");
      else if (!entry.isFile() || !Object.hasOwn(snapshot.files, name))
        throw Error(`unexpected file in owned snapshot workspace: ${name}`);
    }
  }
  const store = new ContentStore(cache);
  async function populate(destination) {
    const inputs = Object.entries(snapshot.files);
    await mapPool(inputs, workspaceFileConcurrency(inputs.length), async ([name, file]) => {
      const target = path.join(destination, relativePath(name));
      try {
        const stat = await lstat(target);
        if (!stat.isFile()) throw Error(`non-file in owned index workspace: ${name}`);
        if (stat.size === file.bytes && digest(await readFile(target)) === file.hash) {
          // chmod of an already-correct mode still changes ctime. An independent
          // reader materializing the SAME frozen snapshot must not invalidate
          // a running collector's exact input seal or force false cache misses.
          const mode = file.mode === "100755" ? 0o755 : 0o644;
          if ((stat.mode & 0o7777) !== mode) await chmod(target, mode);
          return;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const bytes = await store.get(file.hash);
      if (!bytes) throw Error(`snapshot object disappeared: ${name}`);
      await atomicWrite(target, bytes);
      await chmod(target, file.mode === "100755" ? 0o755 : 0o644);
    });
  }
  if (!fresh) {
    await audit(directory);
    await populate(directory);
    return directory;
  }
  // A cold workspace becomes visible only once every input is complete.
  // Otherwise two processes can replace identical files after one process
  // has already returned and sealed them. Losing publishers verify the
  // completed winner instead of changing its inodes or ctimes.
  const staging = await mkdtemp(path.join(parent, "capture-symbol-workspace-"));
  let published = false;
  try {
    await populate(staging);
    try {
      await rename(staging, directory);
      published = true;
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
      await audit(directory);
      await populate(directory);
    }
    return directory;
  } finally {
    if (!published) await removePrivateTree(staging);
  }
}

/** Prebuild-only audit, including configuration inputs not reported as source by a backend. */
export async function auditSnapshot(snapshot, directory) {
  const seen = new Set();
  async function visit(dir, prefix = "") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name,
        target = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(target, name + "/");
      else {
        if (!entry.isFile() || !Object.hasOwn(snapshot.files, name))
          throw Error(`native provider added an unexpected snapshot path: ${name}`);
        seen.add(name);
      }
    }
  }
  if (!(await lstat(directory)).isDirectory()) throw Error("snapshot directory was replaced");
  await visit(directory);
  for (const name of Object.keys(snapshot.files))
    if (!seen.has(name)) throw Error(`native provider removed a frozen snapshot input: ${name}`);
  await mapPool(seen, workspaceFileConcurrency(seen.size), async (name) => {
    const target = path.join(directory, name),
      info = await lstat(target);
    if (!info.isFile()) throw Error(`unexpected file in owned snapshot workspace: ${name}`);
    const expected = snapshot.files[name];
    if (info.size !== expected.bytes || digest(await readFile(target)) !== expected.hash)
      throw Error(`native provider changed a frozen snapshot input: ${name}`);
  });
}
