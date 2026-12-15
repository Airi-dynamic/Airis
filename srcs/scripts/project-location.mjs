/** Locate this checkout without loading page or collection configuration. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_NAME = "project.yaml";

export function findProjectRoot(startDir) {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 16; depth += 1) {
    if (fs.existsSync(path.join(dir, CONFIG_NAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const startDirs = [here, process.cwd()].filter(Boolean);
const locatedProjectRoot = startDirs.map(findProjectRoot).find((directory) => directory !== null);
if (!locatedProjectRoot) {
  throw new Error(`找不到 ${CONFIG_NAME}（已从 ${startDirs.join("、")} 向上查找）`);
}
export const projectRootPath = locatedProjectRoot;
export const projectConfigPath = path.join(projectRootPath, CONFIG_NAME);

export function frameworkPath(root) {
  // Older frozen inputs carry their matching compiler and dependencies in site/.
  return fs.existsSync(path.join(root, "srcs/package.json"))
    ? path.join(root, "srcs")
    : path.join(root, "site");
}

export function documentDirectory(checkout, file) {
  const override = process.env.AIRI_COMPILER_SOURCE_ROOT;
  if (override) {
    const source = path.resolve(override),
      absolute = path.resolve(file);
    if (
      source.startsWith(path.resolve(checkout) + path.sep) &&
      (absolute === source || absolute.startsWith(source + path.sep))
    )
      return source;
  }
  return path.join(checkout, "docs");
}

export function documentLocation(file) {
  const absolute = path.resolve(file);
  const checkout = findProjectRoot(path.dirname(absolute));
  if (checkout) {
    const source = documentDirectory(checkout, absolute);
    if (absolute.startsWith(source + path.sep))
      return { root: checkout, relative: path.relative(source, absolute) };
  }
  for (const directory of ["docs", "src"]) {
    const marker = path.sep + directory + path.sep;
    const offset = checkout ? checkout.length : absolute.lastIndexOf(marker);
    if (offset >= 0 && absolute.startsWith(marker, offset))
      return { root: absolute.slice(0, offset), relative: absolute.slice(offset + marker.length) };
  }
  return null;
}
