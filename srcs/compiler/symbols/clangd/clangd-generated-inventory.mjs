/** Freeze declared compiler-generated reader inputs independently of query reachability.
 * This inventories bytes, not semantic positions or SDK directories. */
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";

const inside = (root, file) => file.startsWith(root + path.sep);
export function clangdGeneratedReaderPaths({ build, commands, declaredOutputs = [] }) {
  if (!path.isAbsolute(build) || !Array.isArray(commands) || !Array.isArray(declaredOutputs))
    throw Error("invalid generated reader inventory inputs");
  const root = path.resolve(build),
    paths = new Set();
  for (const output of declaredOutputs) {
    if (
      typeof output !== "string" ||
      path.isAbsolute(output) ||
      !inside(root, path.resolve(root, output)) ||
      !/\.pb\.(?:h|cc)$/u.test(output)
    )
      throw Error("invalid declared protobuf output");
    paths.add(path.resolve(root, output));
  }
  for (const entry of commands) {
    if (
      typeof entry?.file !== "string" ||
      typeof entry.directory !== "string" ||
      !path.isAbsolute(entry.directory)
    )
      throw Error("invalid generated reader compilation command");
    const file = path.resolve(entry.directory, entry.file);
    // Checked-in generated sources are already in the frozen source snapshot.
    if (!inside(root, file) || !/\.pb\.cc$/u.test(file)) continue;
    paths.add(file);
    paths.add(file.replace(/\.cc$/u, ".h"));
  }
  return [...paths].sort();
}

export async function readClangdGeneratedSource({ build, absolute, snapshot }) {
  const root = path.resolve(build),
    file = path.resolve(absolute);
  if (!inside(root, file) || !/\.pb\.(?:h|cc)$/u.test(file)) return null;
  const [physicalRoot, physicalFile] = await Promise.all([realpath(root), realpath(file)]);
  if (!inside(physicalRoot, physicalFile)) throw Error("generated protobuf source escapes frozen build");
  const bytes = await readFile(file);
  const source = /^\/\/ source: ([^\r\n]+\.proto)$/mu.exec(bytes.toString("utf8"))?.[1];
  if (!source) throw Error(`generated protobuf source provenance missing: ${file}`);
  const candidates = Object.keys(snapshot.files).filter(
    (name) => name === source || name.endsWith("/" + source),
  );
  if (candidates.length !== 1) throw Error(`ambiguous generated protobuf source: ${source}`);
  return {
    name: `@generated/${path.relative(root, file).split(path.sep).join("/")}`,
    origin: candidates[0],
    bytes,
  };
}
