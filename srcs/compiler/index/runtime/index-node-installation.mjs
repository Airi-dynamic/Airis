import path from "node:path";
import { realpath } from "node:fs/promises";
import { runCommand } from "../../../platform/process.mjs";
import { loadProjectSettings } from "../../../scripts/config-runtime.mjs";

export async function prepareNodeInstallation(root, { signal } = {}) {
  const version = loadProjectSettings(root).build.nodeVersion;
  const { stdout } = await runCommand(
    "python3",
    [path.join(root, "srcs/ops/ensure_node.py"), "--required", version, "--managed"],
    process.env,
    { cwd: root, signal, forwardSignals: true, capture: true },
  );
  const directory = stdout.trim().split("\n").at(-1);
  return {
    directory: await realpath(directory),
    command: await realpath(path.join(directory, "bin/node")),
    npm: path.join(directory, "lib/node_modules/npm/bin/npm-cli.js"),
  };
}
