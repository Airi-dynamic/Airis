/** Public reader settings without project/build configuration dependencies. */
import fs from "node:fs";
import path from "node:path";
import { runtimeDefaults } from "../../src/shared/runtime-defaults.mjs";
import { readYaml } from "./yaml-reader.mjs";
export function loadPublicDefaults(root) {
  return Object.fromEntries(
    ["reader", "appearance", "terminal", "math"].map((group) => [
      group,
      {
        ...runtimeDefaults[group],
        ...(fs.existsSync(path.join(root, "config/public", `${group}.yaml`))
          ? readYaml(path.join(root, "config/public", `${group}.yaml`))
          : {}),
      },
    ]),
  );
}
