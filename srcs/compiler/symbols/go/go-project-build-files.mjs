import path from "node:path";
import { runClusterCommand } from "../../publication/delivery/cluster-network.mjs";
import { relativePath } from "../symbols-contract.mjs";
import { isTestSource } from "../symbols-scope.mjs";

/** Use the frozen module's go.mod and go.sum and the same build flags as gopls. */
export async function collectGoProjectBuildFiles(workspace, snapshot, configuration, signal) {
  const module = configuration.module ?? ".";
  if (module !== ".") relativePath(module, "Go compiled module");
  const cwd = path.join(workspace, module);
  const settings = configuration.settings.gopls;
  const environment = { ...process.env, ...configuration.environment, ...settings.env };
  const go = path.join(environment.GOROOT, "bin/go");
  const args = ["list", "-deps", "-json=Dir,GoFiles,Module", ...settings.buildFlags, "./..."];
  const options = { cwd, capture: true, signal, forwardSignals: true };
  const proxy = environment.GOPROXY;
  // A warm module cache has everything. Keep an unavailable route from
  // blocking local discovery and retry only when Go actually needs a module.
  const { stdout } = await runClusterCommand([], go, args, { ...environment, GOPROXY: "off" }, options).catch(
    (error) => {
      if (proxy === "off" || !error.commandOutput?.includes("module lookup disabled by GOPROXY=off"))
        throw error;
      return runClusterCommand((proxy ?? "").split(/[,|]/u), go, args, environment, options);
    },
  );
  const files = new Map();
  for (const record of stdout.trim().split(/\n(?=\{)/u)) {
    const pkg = JSON.parse(record);
    if (!pkg.Module?.Main) continue;
    for (const name of pkg.GoFiles ?? []) {
      const file = path.relative(workspace, path.join(pkg.Dir, name)).split(path.sep).join("/");
      const source = snapshot.files[file];
      if (!isTestSource(file, source)) files.set(file, source?.hash);
    }
  }
  const proof = {
    format: "go-project-build-files/1",
    project: snapshot.project,
    snapshot: snapshot.digest,
    module,
    platform: environment.GOOS,
    arch: environment.GOARCH,
    files: [...files]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([file, sha256]) => ({ file, sha256 })),
  };
  validateGoProjectBuildFiles(proof, snapshot, configuration);
  return proof;
}

export function validateGoProjectBuildFiles(proof, snapshot, configuration) {
  if (proof === undefined) return null; // Legacy frozen readers stay readable.
  if (
    proof?.format !== "go-project-build-files/1" ||
    proof.project !== snapshot.project ||
    proof.snapshot !== snapshot.digest ||
    proof.module !== (configuration.module ?? ".") ||
    proof.platform !== configuration.environment?.GOOS ||
    proof.arch !== configuration.environment?.GOARCH ||
    !Array.isArray(proof.files) ||
    !proof.files.length
  )
    throw Error("Go project compilation proof differs from frozen context");
  if (proof.module !== ".") relativePath(proof.module, "Go compiled module");
  const localModules = proof.localModules ?? [];
  if (
    !Array.isArray(localModules) ||
    (proof.localModules && !localModules.length) ||
    localModules.some(
      (root, at) =>
        typeof root !== "string" ||
        root === proof.module ||
        (at && localModules[at - 1] >= root) ||
        !snapshot.files[`${root}/go.mod`],
    )
  )
    throw Error("Go project compilation proof has invalid local modules");
  for (const root of localModules) relativePath(root, "Go local module");
  const roots = proof.module === "." ? null : [proof.module, ...localModules];
  const names = new Set();
  for (const row of proof.files) {
    relativePath(row.file, "Go compiled source");
    const source = snapshot.files[row.file];
    if (
      names.has(row.file) ||
      !source ||
      source.role === "dependency" ||
      source.language !== "go" ||
      !/^[a-f0-9]{64}$/u.test(row.sha256 ?? "") ||
      row.sha256 !== source.hash ||
      isTestSource(row.file, source) ||
      (roots && !roots.some((root) => row.file.startsWith(root + "/")))
    )
      throw Error("invalid frozen Go project compilation file: " + row.file);
    names.add(row.file);
  }
  return names;
}
export function goProjectSourceAdmitted(name, snapshot, compiled) {
  const source = snapshot.files[name];
  return (
    !compiled || !source || source.language !== "go" || source.role === "dependency" || compiled.has(name)
  );
}
