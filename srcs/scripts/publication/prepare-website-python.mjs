import { fileURLToPath } from "node:url";
import recipe from "../../../config/website-origin-wheels.json" with { type: "json" };
import { preparePythonWheels } from "../../compiler/index/python/index-python-wheels-installation.mjs";

const platform = recipe[`${process.platform}-${process.arch}`];
if (!platform) throw Error("website origin has no declared Python wheels for this host");
const artifacts = [...recipe.common, ...platform];
const wheels = artifacts.map(([name, prefix, sha256]) => ({
  name,
  url: `https://files.pythonhosted.org/packages/${prefix}/${name}`,
  sha256,
}));
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const { command } = await preparePythonWheels(projectRoot, wheels, {
  runtimeScope: "publication",
  required: artifacts.map(([, , , entry]) => entry),
});
console.log(JSON.stringify(command));
