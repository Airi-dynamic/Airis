/** Snapshot only declared local files; no Git collection or index preparation. */
import { readFile, lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { canonical, digest, keyOf } from "../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../storage/storage-access.mjs";
import { relativePath } from "./symbols-contract.mjs";
import {
  classifySource,
  sourceClassificationAbiForPaths,
  opaqueSnapshotAsset as opaqueAsset,
} from "./providers/symbols-source-classification.mjs";
import { frozenInventoryForSnapshot } from "../storage/dependencies/frozen-input-records.mjs";
import { globExpression } from "./local-source-glob.mjs";

const MAX_BLOB = 64 * 1024 * 1024;
async function localTreeRoot(root, project) {
  relativePath(project.root, "local project root");
  const base = path.resolve(root, project.root);
  const rootReal = await realpath(root),
    baseReal = await realpath(base);
  // A docs-root alias is not a resource symlink. Resolve that root once, then
  // require every segment of the declared resource to retain its exact path.
  if (
    baseReal !== path.resolve(rootReal, project.root) ||
    (baseReal !== rootReal && !baseReal.startsWith(rootReal + path.sep))
  )
    throw Error("local project root escapes the docs workspace or is a symbolic link");
  return baseReal;
}
async function readLocalTree(root, project) {
  const baseReal = await localTreeRoot(root, project);
  const includes = (project.include ?? ["**/*"]).map(globExpression),
    excludes = (project.exclude ?? []).map(globExpression),
    entries = [];
  async function visit(directory, prefix = "") {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const name = prefix + entry.name,
        target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw Error(`local project contains a symbolic link: ${name}`);
      if (entry.isDirectory()) await visit(target, name + "/");
      else if (
        entry.isFile() &&
        includes.some((rule) => rule.test(name)) &&
        !excludes.some((rule) => rule.test(name))
      ) {
        const info = await lstat(target);
        if (info.size > MAX_BLOB) throw Error(`local project file exceeds snapshot budget: ${name}`);
        const bytes = await readFile(target);
        entries.push({ name, bytes, hash: digest(bytes), mode: info.mode & 0o111 ? "100755" : "100644" });
      } else if (!entry.isFile()) throw Error(`unsupported local project entry: ${name}`);
    }
  }
  await visit(baseReal);
  if (!entries.length) throw Error("local project include patterns matched no files");
  return {
    base: baseReal,
    entries,
    treeDigest: keyOf(entries.map(({ name, hash, mode }) => ({ name, hash, mode }))),
  };
}
export async function localTreeDigest(root, project) {
  return (await readLocalTree(root, project)).treeDigest;
}
/** Read-only preflight uses exactly the snapshot's path/mode/content rules. */
export async function localTreeInventory(root, project, { snapshot } = {}) {
  const owned = frozenInventoryForSnapshot(snapshot, root);
  if (owned) {
    const { manifest, records, ownsRecord } = owned;
    await localTreeRoot(root, project);
    const prefix = project.root + "/";
    // Physical sharing links and authored links retain the ordinary reader's
    // rejection rules. Missing/older membership schemas keep its full walk.
    if (
      manifest.directoryEntries?.[project.root] &&
      !manifest.sharedDirectories?.some((name) => name === project.root || name.startsWith(prefix))
    ) {
      const includes = (project.include ?? ["**/*"]).map(globExpression),
        excludes = (project.exclude ?? []).map(globExpression),
        selected = [];
      let complete = true;
      const visit = (directory, relative = "") => {
        const names = manifest.directoryEntries[directory];
        if (!Array.isArray(names)) {
          complete = false;
          return;
        }
        for (const child of [...names].sort((a, b) => a.localeCompare(b))) {
          const name = relative + child,
            full = directory + "/" + child;
          if (manifest.directoryStamps?.[full] !== undefined) visit(full, name + "/");
          else {
            const entry = records[path.join(root, full)];
            if (!entry || !ownsRecord(entry) || !entry.hash || !Number.isSafeInteger(entry.mode)) {
              complete = false;
              continue;
            }
            if (includes.some((rule) => rule.test(name)) && !excludes.some((rule) => rule.test(name)))
              selected.push({
                name,
                file: path.join(root, full),
                mode: entry.mode & 0o111 ? "100755" : "100644",
              });
          }
        }
      };
      visit(project.root);
      if (complete) {
        const entries = [];
        for (const item of selected) {
          const input = await snapshot.capture(item.file);
          if (input.size > MAX_BLOB) throw Error(`local project file exceeds snapshot budget: ${item.name}`);
          entries.push({ name: item.name, hash: input.hash, mode: item.mode });
        }
        if (!entries.length) throw Error("local project include patterns matched no files");
        return {
          treeDigest: keyOf(entries),
          files: entries.map(({ name, hash, mode }) => ({ path: name, hash, mode, ...classifySource(name) })),
        };
      }
    }
  }
  const tree = await readLocalTree(root, project);
  return {
    treeDigest: tree.treeDigest,
    files: tree.entries.map(({ name, hash, mode }) => ({ path: name, hash, mode, ...classifySource(name) })),
  };
}
export async function captureLocalSnapshot({ root, cache, id, project }) {
  const before = await readLocalTree(root, project);
  if (before.treeDigest !== project.treeDigest)
    throw Error(`${id}: local project tree digest differs from symbols lock`);
  const store = new ContentStore(cache),
    key = keyOf(
      "navigation-local-snapshot/1",
      sourceClassificationAbiForPaths(before.entries.map(({ name }) => name)),
      id,
      project.root,
      project.treeDigest,
      project.include ?? ["**/*"],
      project.exclude ?? [],
    ),
    receipt = path.join(cache, "snapshots", key + ".json");
  try {
    const old = JSON.parse(await readFile(receipt, "utf8"));
    const encoded = old.digest && (await store.get(old.digest));
    if (encoded) {
      const snapshot = JSON.parse(encoded);
      if (snapshot.key === key && snapshot.treeDigest === project.treeDigest) {
        for (const file of Object.values(snapshot.files))
          if (!(await store.get(file.hash))) throw Error("missing CAS object");
        return { ...snapshot, digest: old.digest, reused: true };
      }
    }
  } catch (error) {
    if (error.code && error.code !== "ENOENT") throw error;
  }
  const files = Object.create(null),
    opaque = [];
  for (const entry of before.entries) {
    const role = classifySource(entry.name);
    if (opaqueAsset(entry.name)) {
      opaque.push({ path: entry.name, hash: entry.hash, bytes: entry.bytes.length, mode: entry.mode });
      continue;
    }
    files[entry.name] = {
      hash: await store.put(entry.bytes),
      bytes: entry.bytes.length,
      mode: entry.mode,
      role: "project",
      ...role,
    };
  }
  const after = await readLocalTree(root, project);
  if (after.treeDigest !== before.treeDigest)
    throw Error(`${id}: local project changed while taking its snapshot`);
  const snapshot = {
    version: 1,
    key,
    project: id,
    revision: project.treeDigest,
    treeDigest: project.treeDigest,
    files,
    repositories: [
      {
        kind: "local",
        root: project.root,
        revision: project.treeDigest,
        prefix: "",
        tree: project.treeDigest,
      },
    ],
    opaque,
    replacements: [],
    externalDependencies: [],
  };
  const address = await store.put(canonical(snapshot));
  await atomicWrite(receipt, canonical({ digest: address }));
  return { ...snapshot, digest: address, reused: false };
}
