/** The Python helper used by LSP candidate discovery and native grammars.
 * Install the original host wheels; never borrow another host's binding hash. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest } from "../../storage/content-identity.mjs";
import { preparePythonWheels } from "./index-python-wheels-installation.mjs";

const recipePath = fileURLToPath(new URL("./python-candidate-wheels.json", import.meta.url));
const repository = fileURLToPath(new URL("../../../..", import.meta.url));
export const CANDIDATE_LANGUAGES = Object.freeze([
  "go",
  "rust",
  "java",
  "python",
  "typescript",
  "javascript",
  "vue",
]);
const grammars = [...CANDIDATE_LANGUAGES, "make", "vim", "cmake", "dockerfile", "starlark"];
let pending;

async function install(root, signal) {
  const recipeBytes = await readFile(recipePath);
  const recipe = JSON.parse(recipeBytes);
  const host = process.platform + "-" + process.arch;
  const wheels = recipe.packages.map((item) => {
    if (!item.wheels[host]) throw Error("candidate grammar wheels unavailable for host: " + host);
    return item.wheels[host];
  });
  const required = [
    path.join(
      "tree_sitter",
      "_binding.cpython-311-" +
        (process.platform === "darwin"
          ? "darwin"
          : (process.arch === "arm64" ? "aarch64" : "x86_64") + "-linux-gnu") +
        ".so",
    ),
    ...["c_sharp", "embedded_template", "yaml"].map((name) =>
      path.join("tree_sitter_" + name, "_binding.abi3.so"),
    ),
    ...recipe.packages.map((item) => path.join(item.name.replaceAll("-", "_"), "__init__.py")),
    ...grammars.map((name) => path.join("tree_sitter_language_pack/bindings", name + ".abi3.so")),
    ...recipe.packages.map((item) =>
      path.join(item.name.replaceAll("-", "_") + "-" + item.version + ".dist-info/RECORD"),
    ),
  ];
  const runtime = await preparePythonWheels(root, wheels, { required, signal });
  const packages = runtime.packages;
  const grammarSha256 = Object.fromEntries(
    await Promise.all(
      grammars.map(async (name) => [
        name,
        digest(await readFile(path.join(packages, "tree_sitter_language_pack/bindings", name + ".abi3.so"))),
      ]),
    ),
  );
  return { ...runtime, grammarSha256, recipeSha256: digest(recipeBytes) };
}

export async function preparePythonCandidates(root = repository, { signal } = {}) {
  pending ??= install(root, signal).catch((error) => {
    pending = null;
    throw error;
  });
  return pending;
}
