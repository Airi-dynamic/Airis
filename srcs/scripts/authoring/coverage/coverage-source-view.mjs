/** Coverage reads the declared Git tree, never the mutable checkout beside it. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const inside = (root, file) => file === root || file.startsWith(root + path.sep);
const slash = (value) => value.split(path.sep).join("/");
const revisionPattern = /^[0-9a-f]{40,64}$/u;

function git(directory, args) {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Glob roots and directory queries share a frozen Git tree. Seek the first
// matching relative path instead of resolving unrelated files in every scope.
// Use JS string order here, independent of Git's byte ordering for UTF-8.
function* descendants(scope, relative) {
  const paths = (scope.paths ??= [...scope.files.keys()].sort());
  const prefix = relative + "/";
  let low = 0,
    high = paths.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (paths[middle] < prefix) low = middle + 1;
    else high = middle;
  }
  for (; low < paths.length && paths[low].startsWith(prefix); low++) yield paths[low];
}

/** Null preserves the filesystem contract for non-versioned/local test fixtures. */
export function createCoverageSourceView(root, data) {
  root = path.resolve(root);
  const sources = data.projectSources ?? [];
  let declared = data.repositories?.map((repository) => ({
    mount: path.resolve(
      root,
      sources.length === 1 && repository.path === sources[0].path ? "." : repository.path,
    ),
    revision: repository.commit,
  }));
  if (!declared) {
    const revisions = [...new Set((data.revisions ?? []).map((record) => record.commit).filter(Boolean))];
    if (revisions.length > 1) throw new Error("覆盖率同一源码仓库必须使用唯一声明提交");
    if (revisions.length) declared = [{ mount: root, revision: revisions[0] }];
  }
  if (!declared?.length) return null;

  const scopes = declared.map((item) => ({
    ...item,
    target: item.mount,
    primary: true,
  }));
  for (const mount of data._sourceMounts ?? []) {
    const location = path.resolve(mount.mount);
    // Core mounts carry checkout provenance; history is authoritative for their tree.
    if (!inside(root, location) || scopes.some((scope) => scope.mount === location)) continue;
    if (mount.revision)
      scopes.push({
        mount: location,
        target: mount.target,
        revision: mount.revision,
      });
  }
  for (const scope of scopes) {
    if (!inside(root, scope.mount) || !revisionPattern.test(scope.revision ?? ""))
      throw new Error(`覆盖率源码视图非法: ${scope.mount} @ ${scope.revision}`);
  }
  scopes.sort((a, b) => b.mount.length - a.mount.length);
  const blobs = new Map();

  const load = (scope) => {
    if (scope.files) return scope;
    try {
      const parent =
        !scope.primary &&
        scopes.find((candidate) => candidate !== scope && inside(candidate.mount, scope.mount));
      if (parent) {
        const prefix = slash(path.relative(parent.mount, scope.mount));
        const pinned = load(parent).gitlinks.get(prefix);
        // A submodule belongs to its parent's historical tree. The registered
        // target locates its object database, not a replacement revision.
        if (pinned) {
          scope.revision = pinned;
          scope.gitlinkParent = parent;
        }
      }
      const target = fs.realpathSync(scope.target);
      // Verify the worktree and commit together. When ^{commit} resolves to
      // a different ID, retain the original type check to reject tag objects.
      const info = git(target, [
        "rev-parse",
        "--show-toplevel",
        "--verify",
        scope.revision + "^{commit}",
      ]).trimEnd();
      const split = info.lastIndexOf("\n");
      if (split < 0) throw new Error("无法解析 Git 工作区和提交");
      const top = fs.realpathSync(info.slice(0, split));
      if (top !== target) throw new Error("来源必须是 Git 仓库根目录");
      if (
        info.slice(split + 1) !== scope.revision &&
        git(target, ["cat-file", "-t", scope.revision]).trim() !== "commit"
      )
        throw new Error("声明对象不是 commit");
      scope.target = target;
      scope.files = new Map();
      scope.gitlinks = new Map();
      for (const entry of git(target, ["ls-tree", "-r", "-z", scope.revision]).split("\0")) {
        if (!entry) continue;
        const match = /^(\d+) (\S+) ([0-9a-f]+)\t([\s\S]+)$/u.exec(entry);
        if (!match) throw new Error("无法解析 Git tree 条目");
        const [, mode, type, oid, file] = match;
        if (file.split("/").some((part) => !part || part === "." || part === ".."))
          throw new Error(`不安全的 Git tree 路径: ${file}`);
        // Symlinks and gitlinks are not ordinary source. A gitlink is visible only
        // through its separately declared, pinned dependency scope above.
        if (type === "blob" && ["100644", "100755"].includes(mode)) scope.files.set(file, oid);
        if (type === "commit" && mode === "160000") scope.gitlinks.set(file, oid);
      }
      return scope;
    } catch (error) {
      scope.files = undefined;
      throw new Error(`覆盖率无法读取声明源码 ${scope.mount} @ ${scope.revision}: ${error.message}`, {
        cause: error,
      });
    }
  };
  const owner = (file) => {
    file = path.resolve(file);
    return inside(root, file) ? scopes.find((scope) => inside(scope.mount, file)) : undefined;
  };
  const entry = (file) => {
    const scope = owner(file);
    if (!scope) return null;
    const relative = slash(path.relative(scope.mount, path.resolve(file)));
    const oid = load(scope).files.get(relative);
    return oid ? { scope, relative, oid } : null;
  };

  return {
    hasFile(file) {
      return Boolean(entry(file));
    },
    hasDirectory(directory) {
      directory = path.resolve(directory);
      if (!inside(root, directory)) return false;
      const scope = owner(directory);
      if (!scope) return scopes.some((candidate) => candidate.primary && inside(directory, candidate.mount));
      if (directory === scope.mount) return load(scope).files.size > 0;
      return !descendants(load(scope), slash(path.relative(scope.mount, directory))).next().done;
    },
    listFiles(base, ignoredDirectories = []) {
      base = path.resolve(base);
      if (!inside(root, base)) throw new Error(`源码目录越出 sourceRoot: ${base}`);
      const files = new Set();
      for (const scope of scopes) {
        if (!inside(base, scope.mount) && !inside(scope.mount, base)) continue;
        // A broad primary glob must not acquire files from separately mounted
        // dependencies that filesystem traversal would never have followed.
        if (!scope.primary && !inside(scope.mount, base)) continue;
        const tree = load(scope);
        // A literal glob may name a file. A glob above this mount visits
        // the entire scope, with the original owner and ignore rules below.
        const subpath = inside(scope.mount, base) ? slash(path.relative(scope.mount, base)) : "";
        const candidates = !subpath
          ? tree.files.keys()
          : tree.files.has(subpath)
            ? [subpath]
            : descendants(tree, subpath);
        for (const relative of candidates) {
          const file = path.join(scope.mount, relative);
          if (owner(file) !== scope || !inside(base, file)) continue;
          if (
            slash(path.relative(root, file))
              .split("/")
              .slice(0, -1)
              .some((p) => ignoredDirectories.includes(p))
          )
            continue;
          files.add(file);
        }
      }
      return [...files].sort();
    },
    identity(file) {
      const found = entry(file);
      if (!found) throw new Error(`声明 Git 树中没有普通源码文件: ${file}`);
      return `${found.scope.target}\0${found.scope.revision}\0${found.relative}`;
    },
    describe(file) {
      const found = entry(file);
      if (!found) throw new Error(`声明 Git 树中没有普通源码文件: ${file}`);
      return { root: found.scope.target, revision: found.scope.revision, file: found.relative };
    },
    matchesBinding(file, repository, revision, source) {
      const found = entry(file);
      if (!found) return false;
      for (let scope = found.scope; scope; scope = scope.gitlinkParent) {
        if (
          scope.target === repository &&
          scope.revision === revision &&
          slash(path.relative(scope.mount, path.resolve(file))) === source
        )
          return true;
      }
      return false;
    },
    readFile(file) {
      const found = entry(file);
      if (!found) throw new Error(`声明 Git 树中没有普通源码文件: ${file}`);
      const key = `${found.scope.target}\0${found.oid}`;
      if (!blobs.has(key)) blobs.set(key, git(found.scope.target, ["cat-file", "blob", found.oid]));
      return blobs.get(key);
    },
  };
}
