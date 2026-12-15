import { fileURLToPath } from "node:url";
import { preparePythonWheels } from "../../index/python/index-python-wheels-installation.mjs";
import recipe from "../../../../config/publication-wheels.json" with { type: "json" };

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const wheels = recipe.map(([name, prefix, sha256]) => ({
  name,
  url: `https://files.pythonhosted.org/packages/${prefix}/${name}`,
  sha256,
}));
const required = recipe.map(([, , , entry]) => entry);

export async function publicationPython(projectRoot = root, { signal } = {}) {
  // Authorization, transfer and retirement use the same SDK recipe. A host
  // venv can be upgraded independently while a command is still running.
  return (await preparePythonWheels(projectRoot, wheels, { required, signal, runtimeScope: "publication" }))
    .command;
}
