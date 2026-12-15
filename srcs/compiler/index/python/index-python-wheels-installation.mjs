/** Install declared wheels into an isolated environment of the pinned CPython.
 * Downloads are authenticated before the offline pip installation begins. */
import path from "node:path";
import { homedir } from "node:os";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { keyOf } from "../../storage/content-identity.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { acquireOriginalSource } from "../../source/inputs/original-source-acquisition.mjs";
import { preparePythonRuntime } from "./index-python-installation.mjs";
import { frozenCommandOrigin } from "../../command/inputs/command-input-origin.mjs";
import { runCommand } from "../../../platform/process.mjs";

export async function preparePythonWheels(
  root,
  wheels,
  { required, executables = [], signal, runtimeScope } = {},
) {
  root = (await frozenCommandOrigin(root)) ?? root;
  // Registered sites share the framework's authenticated source archives.
  // Keep all imports and recipes bound to the command's own projection.
  const caller = process.env.AIRI_DOCS_CALLER_ROOT;
  if (runtimeScope && caller && path.dirname(root) === path.join(caller, ".cache/registered-sites"))
    root = caller;
  const python = await preparePythonRuntime(root, { signal, runtimeScope });
  const base = path.join(homedir(), ".local/share/docs-symbol-tools/runtime-cache/python");
  const key = keyOf(python.source, wheels);
  const directory = path.join(base, runtimeScope ? keyOf(key, runtimeScope) : key);
  const packages = path.join(directory, "lib/python3.11/site-packages");
  const command = path.join(directory, "bin/python");
  const consumed = [
    command,
    ...required.map((file) => path.join(packages, file)),
    ...executables.map((file) => path.join(directory, "bin", file)),
  ];
  const present = async () =>
    (
      await Promise.all(
        consumed.map((file) =>
          stat(file).catch((error) => {
            if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
            throw error;
          }),
        ),
      )
    ).every(Boolean);
  await mkdir(base, { recursive: true });
  const release = await acquireCommandInputLock(directory + ".install.lock", { signal });
  let staging;
  try {
    if (!(await present())) {
      const archives = await Promise.all(
        wheels.map((wheel) => acquireOriginalSource(root, wheel, { signal })),
      );
      staging = await mkdtemp(directory + ".install-");
      const environment = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
      await runCommand(python.command, ["-m", "venv", "--without-pip", staging], environment, {
        cwd: root,
        signal,
        forwardSignals: true,
      });
      await runCommand(
        python.command,
        [
          "-m",
          "pip",
          "--python",
          path.join(staging, "bin/python"),
          "install",
          "--no-index",
          "--no-deps",
          "--no-compile",
          "--disable-pip-version-check",
          ...archives,
        ],
        environment,
        { cwd: root, signal, forwardSignals: true },
      );
      await rm(directory, { recursive: true, force: true });
      await rename(staging, directory);
      staging = null;
    }
    return { directory, packages, command, sources: [python.source, ...wheels] };
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    await release();
  }
}
