/** Shared frozen file inventory for coverage and reader navigation. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { globRegex } from "../../../platform/relative-glob.mjs";
const slash = (value) => value.split(path.sep).join("/");
const isFile = (value) => fs.existsSync(value) && fs.statSync(value).isFile();
const inside = (root, value) => value === root || value.startsWith(root + path.sep);
export function walk(directory, ignoredDirectories) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => {
      if (e.isDirectory() && ignoredDirectories.includes(e.name)) return [];
      const p = path.join(directory, e.name);
      // Never recursively follow symlinks into another checkout or a cycle.
      return e.isDirectory() ? walk(p, ignoredDirectories) : e.isFile() ? [p] : [];
    });
}

export function sourceIncludePattern(pattern) {
  if (typeof pattern === "string" && pattern.endsWith("/")) {
    // A trailing slash selects every file below this source directory.
    // Validate the directory itself before adding the recursive glob.
    const directory = pattern.slice(0, -1);
    if (/[*?{}]/u.test(directory)) throw new Error(`目录 include 不接受 glob: ${pattern}`);
    globRegex(directory);
    return `${pattern}**`;
  }
  return pattern;
}

const verifiedMountRevisions = new Map();
function verifiedMount(mount) {
  const target = fs.realpathSync(mount.target);
  const key = `${target}\0${mount.revision ?? ""}`;
  if (!verifiedMountRevisions.has(key)) {
    let valid = false;
    if (/^[0-9a-f]{40,64}$/u.test(mount.revision ?? "")) {
      try {
        const actual = execFileSync("git", ["-C", target, "rev-parse", "--verify", "HEAD^{commit}"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        valid = actual === mount.revision;
      } catch {}
    }
    verifiedMountRevisions.set(key, valid);
  }
  return verifiedMountRevisions.get(key);
}

export function allowedSourcePath(root, file, mounts = []) {
  const lexical = path.resolve(file);
  const resolved = fs.realpathSync(file);
  if (inside(fs.realpathSync(root), resolved)) return true;
  return mounts.some(
    (mount) =>
      inside(path.resolve(mount.mount), lexical) &&
      inside(fs.realpathSync(mount.target), resolved) &&
      verifiedMount(mount),
  );
}

export function expandSources(root, include, settings, mounts = [], sourceView = null) {
  const selected = new Set();
  const inventories = new Map();
  for (const declaredPattern of include) {
    const pattern = sourceIncludePattern(declaredPattern);
    const re = globRegex(pattern);
    // Expand braces before finding the static directory prefix. A target such as
    // {repair,checker}/... must not enumerate an entire monorepo or its build tree.
    let expanded = [pattern];
    while (expanded.some((p) => p.includes("{"))) {
      expanded = expanded.flatMap((p) => {
        const m = /\{([^{}]+)\}/u.exec(p);
        return m
          ? m[1].split(",").map((part) => p.slice(0, m.index) + part + p.slice(m.index + m[0].length))
          : [p];
      });
      if (expanded.length > settings.maxGlobExpansions)
        throw new Error(`glob 展开超过 ${settings.maxGlobExpansions} 项，请拆分声明: ${pattern}`);
    }
    const candidates = new Set();
    for (const p of expanded) {
      globRegex(p); // Brace alternatives must not hide ../ or empty path segments.
      const magic = p.search(/[*?]/u);
      const prefix = magic < 0 ? p : p.slice(0, magic);
      const base =
        magic < 0 ? path.join(root, prefix) : path.join(root, prefix.slice(0, prefix.lastIndexOf("/") + 1));
      if (
        slash(path.relative(root, base))
          .split("/")
          .some((part) => settings.ignoreDirectories.includes(part))
      )
        continue;
      if (!sourceView && fs.existsSync(base) && !allowedSourcePath(root, base, mounts))
        throw new Error(`glob 目录越出 sourceRoot: ${p}`);
      if (!inventories.has(base))
        inventories.set(
          base,
          sourceView
            ? sourceView.listFiles(base, settings.ignoreDirectories)
            : isFile(base)
              ? [base]
              : walk(base, settings.ignoreDirectories),
        );
      inventories.get(base).forEach((file) => candidates.add(file));
    }
    const matches = [...candidates].map((p) => slash(path.relative(root, p))).filter((p) => re.test(p));
    if (!matches.length) throw new Error(`源码 include 未匹配任何文件: ${pattern}（sourceRoot=${root}）`);
    matches.forEach((p) => selected.add(p));
  }
  return [...selected].sort();
}
