/** Genuine Bazel compile commands, with build writes outside the frozen tree. */
import path from "node:path";
import { readFile, mkdir, chmod, realpath, lstat, readdir } from "node:fs/promises";
import { atomicWrite } from "../../storage/store.mjs";
import { fileDigest } from "../../storage/dependencies/file-digest.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { relativePath } from "../symbols-contract.mjs";
import { sealInputs } from "../providers/symbols-input-seal.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { acquireOriginalSource } from "../../source/inputs/original-source-acquisition.mjs";
import { cpuWorkers, ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
import { runClusterCommand } from "../../publication/delivery/cluster-network.mjs";
const inside = (root, file) => file === root || file.startsWith(root + path.sep);

export async function prepareBazelInstallation(root, config, { signal } = {}) {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw Error("This Bazel collection needs a Linux x86-64 producer");
  const command = await acquireOriginalSource(root, config.executable, { signal });
  await chmod(command, 0o755);
  return { command, sha256: config.executable.sha256 };
}

export async function bazelCommand(config) {
  const item = config.bazel;
  if (
    !item ||
    !path.isAbsolute(item.command ?? "") ||
    !/^[a-f0-9]{64}$/u.test(item.sha256 ?? "") ||
    digest(await readFile(item.command)) !== item.sha256
  )
    throw Error("Bazel executable requires its exact digest");
  if (
    !Array.isArray(item.targets) ||
    !item.targets.length ||
    item.targets.some((x) => typeof x !== "string" || !/^\/\/[A-Za-z0-9_./:+-]+$/u.test(x))
  )
    throw Error("explicit Bazel production targets required");
  return item.command;
}

export function bazelActionCommands(graph, source) {
  if (!Array.isArray(graph.actions)) throw Error("native Bazel action graph missing");
  return graph.actions
    .filter((x) => x.mnemonic === "CppCompile")
    .map((action) => {
      const args = action.arguments;
      if (!Array.isArray(args) || !args.length || args.includes("@"))
        throw Error("unsupported Bazel compiler action");
      const at = args.indexOf("-c");
      if (at < 0 || typeof args[at + 1] !== "string")
        throw Error("Bazel compile action has no exact source operand");
      if (args.some((x) => x.startsWith("@")))
        throw Error("Bazel response files require explicit native expansion");
      return { file: args[at + 1], arguments: args, directory: source };
    });
}

/** Rebase only compiler path operands. Definitions, flags and order are retained. */
export function projectBazelCommands(
  entries,
  { source, workspace, snapshot, preferredTargets = {}, externalRoot = path.join(source, "external") },
) {
  if (!Array.isArray(entries) || !entries.length) throw Error("empty Bazel compile database");
  const output = [],
    seen = new Map();
  const local = (name) => Object.hasOwn(snapshot.files, name);
  const operand = (value) => {
    if (path.isAbsolute(value)) return value;
    if (value === ".") return workspace;
    if (value === "external" || value.startsWith("external/"))
      return path.join(externalRoot, value.slice("external".length));
    if (value.startsWith("bazel-out/")) return path.resolve(source, value);
    return path.resolve(workspace, value);
  };
  for (const item of entries) {
    if (
      typeof item?.file !== "string" ||
      !Array.isArray(item.arguments) ||
      !item.arguments.length ||
      path.resolve(item.directory) !== source
    )
      throw Error("Bazel database has an unexpected source context");
    const name = path.relative(source, path.resolve(source, item.file)).split(path.sep).join("/");
    // Dependency TUs are compiler inputs, not additional authored roots. Their
    // headers remain available through the unchanged genuine include operands.
    if (!local(name) || isTestSource(name, snapshot.files[name]) || !/\.(?:c|cc|cpp|cxx)$/u.test(name))
      continue;
    const preferred = preferredTargets[name];
    if (preferred !== undefined) {
      if (typeof preferred !== "string" || !/^[_a-zA-Z0-9.+-]+$/u.test(preferred))
        throw Error("invalid explicit Bazel compilation target");
      const output = item.arguments[item.arguments.indexOf("-o") + 1];
      if (typeof output !== "string" || !output.includes("/_objs/" + preferred + "/")) continue;
    }
    const args = [];
    for (let i = 0; i < item.arguments.length; i++) {
      const value = item.arguments[i];
      if (typeof value !== "string" || value.includes("\0")) throw Error("invalid Bazel compiler argument");
      // GCC's system-header path spelling option is unsupported by clang. This
      // is the same driver-only projection used by the upstream Bazel exporter;
      // do not remove definitions, include roots or language/ABI flags.
      if (value === "-fno-canonical-system-headers") continue;
      if (
        ["-I", "-isystem", "-iquote", "-include", "-imacros", "-isysroot", "--sysroot", "-o", "-MF"].includes(
          value,
        )
      ) {
        if (typeof item.arguments[i + 1] !== "string") throw Error("missing Bazel compiler path operand");
        const projected = [value, operand(item.arguments[++i])];
        args.push(...projected);
      } else {
        const projected = /^-I.+/u.test(value)
          ? "-I" + operand(value.slice(2))
          : value === item.file
            ? path.resolve(workspace, name)
            : value;
        args.push(projected);
      }
    }
    // Keep Clang's driver warnings separate from errors parsing GCC-built code.
    args.push("-Wno-error");
    const entry = { directory: workspace, file: path.resolve(workspace, name), arguments: args };
    const before = seen.get(name);
    // Bazel may emit identical entries through several top-level targets. It
    // may not silently choose between genuinely different compiler variants.
    if (before && keyOf(before.arguments) !== keyOf(args))
      throw Error("Bazel authored source has multiple compile variants: " + name);
    if (!before) {
      seen.set(name, entry);
      output.push(entry);
    }
  }
  if (!output.length) throw Error("Bazel database has no frozen authored translation units");
  return output;
}

async function sourceCopy(workspace, source, snapshot) {
  await mkdir(source, { recursive: true });
  for (const [name, item] of Object.entries(snapshot.files)) {
    relativePath(name, "Bazel frozen source");
    const bytes = await readFile(path.join(workspace, name));
    if (digest(bytes) !== item.hash) throw Error("Bazel source differs from snapshot: " + name);
    const target = path.join(source, name);
    const prior = await readFile(target).catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
    if (prior && digest(prior) !== item.hash) throw Error("Bazel source copy was modified: " + name);
    if (!prior) {
      await atomicWrite(target, bytes);
      await chmod(target, item.mode === "100755" ? 0o755 : 0o644);
    }
  }
}

/** Seal the actual dependency and generated include operands, not an SDK guessed
 * from the host. The inventory contributes to raw query identity as well. */
export async function bazelCompilationInputs(build, commands, expected) {
  const roots = JSON.parse(await readFile(path.join(build, "bazel-input-roots.json"), "utf8"));
  if (
    roots.schema !== "bazel-native-input-roots/1" ||
    !Array.isArray(roots.directories) ||
    roots.directories.some((x) => typeof x !== "string" || !path.isAbsolute(x) || path.resolve(x) !== x)
  )
    throw Error("invalid native Bazel input roots");
  const physicalBuild = await realpath(build),
    permitted = [physicalBuild, ...roots.directories];
  const directories = new Set([path.join(build, "airi-header-contexts")]),
    pairs = new Map();
  for (const entry of commands) {
    if (!Array.isArray(entry.arguments)) continue; // projected headers inherit an inventoried TU
    for (let i = 0; i < entry.arguments.length; i++) {
      const arg = entry.arguments[i];
      if (["-I", "-isystem", "-iquote"].includes(arg)) directories.add(entry.arguments[++i]);
      else if (arg.startsWith("-I")) directories.add(arg.slice(2));
    }
  }
  const visited = new Set(),
    links = new Map();
  // One shared IO allowance for the whole directory frontier, including
  // aliased include roots. File digest and final seal remain independent.
  let pending = [...directories].filter((directory) => inside(build, directory)).sort();
  while (pending.length) {
    const next = [];
    await mapPool(pending, ioConcurrency(pending.length), async (file) => {
      let actual;
      try {
        actual = await realpath(file);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (!permitted.some((root) => inside(root, actual)))
        throw Error("Bazel compiler input escapes authenticated roots: " + file);
      if (file !== actual) links.set(file, actual);
      if (visited.has(actual)) return;
      visited.add(actual);
      const info = await lstat(actual);
      if (info.isDirectory()) {
        for (const row of await readdir(actual)) next.push(path.join(actual, row));
      } else if (info.isFile()) {
        // Link outputs do not participate in preprocessing.
        if (/\.(?:a|o|so(?:\.\d+)*)$/u.test(actual)) return;
        pairs.set(actual, await fileDigest(actual, { size: info.size }));
      } else throw Error("unsupported Bazel compiler input: " + file);
    });
    pending = next;
  }
  const entries = [...pairs].sort(([a], [b]) => a.localeCompare(b, "en"));
  if (!entries.length) throw Error("Bazel dependency input inventory is empty");
  // Include the search topology. Swapping two aliases can leave the set of
  // physical files identical but change which declaration an include finds.
  const identity = keyOf(
    "bazel-compilation-inputs/2",
    roots,
    [...links].sort(([a], [b]) => a.localeCompare(b, "en")),
    entries,
  );
  if (expected !== undefined && expected !== identity) return null;
  const outputRoot = await realpath(path.join(build, "source/bazel-out"));
  const externalRoot = await realpath(path.join(build, "bazel-output/external"));
  // These artifacts belong to Bazel external repositories, not authored
  // project proto files. Keep them as authenticated compiler inputs without
  // admitting their source text into project-only navigation delivery.
  const externalGeneratedFiles = new Set(
    entries
      .map(([name]) => name)
      .filter(
        (name) =>
          (inside(externalRoot, name) ||
            (inside(outputRoot, name) && /^[^/]+\/bin\/external\//u.test(path.relative(outputRoot, name)))) &&
          /\.pb\.(?:h|cc)$/u.test(name),
      ),
  );
  return {
    identity,
    files: entries.length,
    verify: await sealInputs(entries),
    externalGeneratedFiles,
  };
}

// A new frozen tree needs a new output base, even for an edit to one source.
// Let Bazel reuse prerequisite actions by their native keys. The action store
// never stands in for aquery, the header audit or the final include seal.
function prerequisiteCacheOptions(rc, build, config, snapshot) {
  // The disk cache eligibility flags below are the Bazel 6.1.1 Linux protocol.
  if (config.bazel.sha256 !== "651a20d85531325df406b38f38a1c2578c49d5e61128fba034f5b6abdb3d303f") return [];
  const directives = rc
    .split(/\r?\n/u)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const options = [];
  // An archive in an overlay cannot be hardlinked into a separate build
  // mount. Bazel 6 otherwise fetches it again after the failed link.
  if (directives.includes("--experimental_repository_cache_hardlinks"))
    options.push("--noexperimental_repository_cache_hardlinks");
  // Keep project-owned disk/remote policy, including imported rc files.
  if (
    /(?:^|\s)(?:try-)?import\s|--(?:disk_cache|remote_cache|remote_executor|modify_execution_info)\b/u.test(
      directives,
    )
  )
    return options;
  const namespace = keyOf(
    "bazel-compilation-prerequisites/1",
    snapshot.project,
    config.bazel.sha256,
    config.bazel.opensslPrefix,
    config.nativeToolchain?.inputs ?? [],
    process.platform,
    process.arch,
  );
  // A restored tree artifact can materialize symlinked headers as copies.
  // Leave generators and foreign build systems on the ordinary local path.
  return [
    ...options,
    "--noincompatible_remote_results_ignore_disk",
    "--modify_execution_info=^(?!(CppCompile|CppLink|CppArchive)$).*=+no-cache",
    "--disk_cache=" + path.join(path.dirname(build), "bazel-actions", namespace),
  ];
}

export async function configureBazelWorkspace(workspace, build, config, snapshot) {
  const command = await bazelCommand(config);
  if (!snapshot.files["BUILD.bazel"] || !snapshot.files["MODULE.bazel"])
    throw Error("frozen Bazel build declarations missing");
  await mkdir(build, { recursive: true });
  workspace = await realpath(workspace);
  build = await realpath(build);
  const source = path.join(build, "source");
  await sourceCopy(workspace, source, snapshot);
  const output = path.join(build, "bazel-output");
  const rc = await readFile(path.join(source, ".bazelrc"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const registries = [...rc.matchAll(/(?:^|\s)--registry(?:=|\s+)(https?:\/\/[^\s'"]+)/gu)].map(
    ([, url]) => url,
  );
  const run = (args, capture = true) => {
    const timeoutMs = config.bazel.timeoutMs ?? 0;
    const deadline = timeoutMs === 0 ? undefined : AbortSignal.timeout(timeoutMs);
    const signal =
      deadline && config.signal ? AbortSignal.any([deadline, config.signal]) : (deadline ?? config.signal);
    return runClusterCommand(
      args[0] === "info" ? [] : registries,
      command,
      ["--nosystem_rc", "--nohome_rc", "--output_base=" + output, ...args],
      { ...process.env, GIT_CEILING_DIRECTORIES: build },
      { cwd: source, capture, signal },
    );
  };
  const jobs = "--jobs=" + String(config.bazel.jobs ?? cpuWorkers({ perWorkerBytes: 2 * 2 ** 30 }));
  const openssl = config.bazel.opensslPrefix;
  const sdk = openssl
    ? [
        "--action_env=OPENSSL_ROOT_DIR=" + openssl,
        "--action_env=CMAKE_PREFIX_PATH=" + openssl,
        "--action_env=PKG_CONFIG_PATH=" + path.join(openssl, "lib/pkgconfig"),
      ]
    : [];
  await run(
    [
      "build",
      "-c",
      "dbg",
      "--output_groups=compilation_prerequisites_INTERNAL_",
      ...prerequisiteCacheOptions(rc, build, config, snapshot),
      jobs,
      ...sdk,
      ...config.bazel.targets,
    ],
    false,
  );
  const query = 'mnemonic("CppCompile", filter("^//", deps(set(' + config.bazel.targets.join(" ") + "))))";
  const { stdout } = await run([
    "aquery",
    "-c",
    "dbg",
    query,
    "--output=jsonproto",
    "--include_commandline",
    jobs,
    ...sdk,
    "--noshow_progress",
  ]);
  const install = await realpath((await run(["info", "install_base"])).stdout.trim());
  const embedded = await realpath(path.join(install, "embedded_tools"));
  if (!inside(install, embedded)) throw Error("Bazel embedded tools escape its actual installation");
  await atomicWrite(
    path.join(build, "bazel-input-roots.json"),
    JSON.stringify({
      schema: "bazel-native-input-roots/1",
      producerSha256: config.bazel.sha256,
      directories: [embedded],
    }) + "\n",
  );
  for (const [name, item] of Object.entries(snapshot.files))
    if (digest(await readFile(path.join(source, name))) !== item.hash)
      throw Error("Bazel changed a frozen source: " + name);
  return projectBazelCommands(bazelActionCommands(JSON.parse(stdout), source), {
    source,
    workspace,
    snapshot,
    externalRoot: path.join(output, "external"),
    preferredTargets: config.bazel.preferredTargets,
  });
}
