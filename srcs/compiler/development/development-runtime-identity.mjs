import path from "node:path";
import { readdir } from "node:fs/promises";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { keyOf } from "../storage/content-identity.mjs";
import { inside } from "./dev-inputs.mjs";
import { RESOURCE_RUNTIME } from "../../scripts/config/resource-layout.mjs";

/** Reconciliation observes the implementation independently of Vite events.
 * It never supplies compiler admission evidence or an input-success receipt. */
export async function developmentRuntimeIdentity(root, inputs, dynamic = new Set()) {
  const snapshot = new InputSnapshot({}, { full: true, ioConcurrency: 8 });
  const hostRuntime = path.join(root, RESOURCE_RUNTIME);
  const entries = new Set([
    path.join(root, "srcs/compiler/build.mjs"),
    ...inputs.files.filter((file) => !inside(inputs.source, file)),
  ]);
  async function configurations(directory) {
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of children) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await configurations(file);
      else if (file !== hostRuntime && /\.(?:ya?ml|json|toml)$/u.test(entry.name)) entries.add(file);
    }
  }
  await configurations(path.join(root, "config"));
  const closure = await snapshot.dependencies.closure([...entries]);
  // Browser inputs belong to the bundler's dependency graph, not the resident
  // Node module lifetime. An actual Node import still appears in `closure`,
  // including imports whose files happen to live in the client directory.
  const browserRoots = ["srcs/src/client", "srcs/src/styles"].map((name) => path.join(root, name));
  const dependencies = await snapshot.dependencies.closure(
    [...dynamic].filter(
      (file) =>
        file !== hostRuntime &&
        !inside(inputs.source, file) &&
        !browserRoots.some((directory) => inside(directory, file)),
    ),
    { client: true },
  );
  const identity = (values) => [...values].map(([file, value]) => [file, value?.hash ?? null]);
  return keyOf("development-runtime/2", identity(closure), identity(dependencies));
}
