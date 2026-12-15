/** Derive validator code identity from its resolved static module graph.
 * Runtime-read schemas/configuration remain explicit proof inputs. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { build } from "esbuild";
import { keyOf, digest } from "../content-identity.mjs";
const builtins = new Set(
  builtinModules.flatMap((name) => [name, name.startsWith("node:") ? name : "node:" + name]),
);
export async function proofVerifierIdentity({ root, entries, runtime = process.versions.node }) {
  root = path.resolve(root);
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.some((name) => path.isAbsolute(name) || name.split("/").includes(".."))
  )
    throw Error("invalid verifier entrypoints");
  const result = await build({
    absWorkingDir: root,
    entryPoints: entries,
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    outdir: ".proof-virtual-output",
  });
  const unknown = result.warnings.filter((warning) => /dynamic-import|require-call/.test(warning.id ?? ""));
  if (unknown.length) throw Error("verifier has an unresolved dynamic dependency");
  for (const value of Object.values(result.metafile.outputs))
    for (const item of value.imports)
      if (item.external && !builtins.has(item.path))
        throw Error("unsealed verifier dependency: " + item.path);
  const modules = new Map();
  for (const name of Object.keys(result.metafile.inputs)) {
    const absolute = path.resolve(root, name),
      relative = path.relative(root, absolute).split(path.sep).join("/");
    const vendor = absolute.split(path.sep + "node_modules" + path.sep);
    const identity = vendor.length > 1 ? "node_modules/" + vendor.at(-1).split(path.sep).join("/") : relative;
    if (identity.startsWith("../")) throw Error("verifier dependency escapes source and packages");
    const hash = digest(await readFile(absolute));
    if (modules.has(identity) && modules.get(identity) !== hash)
      throw Error("conflicting verifier module identity");
    modules.set(identity, hash);
  }
  const inputs = [...modules].sort(([a], [b]) => a.localeCompare(b));
  return {
    identity: keyOf("ProofVerifier/1", { entries: [...entries].sort(), runtime, modules: inputs }),
    runtime,
    entries: [...entries].sort(),
    modules: inputs,
  };
}
