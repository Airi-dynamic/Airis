/** Automatic normalization-code dependency identity. Never a raw RPC key.
 * esbuild resolves static imports/reexports/requires and literal dynamic imports
 * without executing any module. Runtime-loaded non-module assets remain explicit. */
import path from "node:path";
import { readFile, lstat, realpath } from "node:fs/promises";
import { build } from "esbuild";
import { isBuiltin } from "node:module";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import { semanticClosureOmissions } from "../../../scripts/semantic-closure-boundary.mjs";
import { frozenCommandOrigin } from "../../command/inputs/command-input-origin.mjs";
import { workspaceSymbolPlanFiles } from "../../symbols/workspace/workspace-symbol-plan-files.mjs";
const memo = new Map();
const inflight = new Map();
const observe = async (filename) => {
  const value = await lstat(filename, { bigint: true });
  if (!value.isFile() && !value.isDirectory()) throw Error("redirected normalization dependency");
  return { stamp: fileStamp(value), stable: stableTimestamp(value) };
};

export async function semanticModuleClosure(
  entries,
  { root, read, assets = [], packageLocks = [], workspaceSymbolPlans } = {},
) {
  if (!path.isAbsolute(root ?? "") || !Array.isArray(entries) || !entries.length)
    throw Error("explicit normalization module roots required");
  // esbuild reports resolved real paths. A frozen command runtime is entered
  // through a symlink, so compare against the same physical root.
  root = await realpath(path.resolve(root));
  const options = { root, read, assets, packageLocks, workspaceSymbolPlans };
  const cacheKey = keyOf(
    root,
    [...entries].sort(),
    [...assets].sort(),
    [...packageLocks].sort(),
    workspaceSymbolPlans === undefined ? null : [...new Set(workspaceSymbolPlans)].sort(),
  );
  // Concurrent consumers of the SAME authenticated immutable acquisition own
  // one observation. Mutable/live roots and caller-supplied readers still make
  // their independent observations; equal entry names alone grant no reuse.
  if (!read && (await frozenCommandOrigin(root))) {
    const pending = inflight.get(cacheKey);
    if (pending) {
      const value = await pending;
      return { ...structuredClone(value), cache: { status: "hit", moduleReads: 0 } };
    }
    const work = capture(entries, options, cacheKey);
    inflight.set(cacheKey, work);
    try {
      return structuredClone(await work);
    } finally {
      if (inflight.get(cacheKey) === work) inflight.delete(cacheKey);
    }
  }
  return capture(entries, options, cacheKey);
}
async function capture(entries, { root, read, assets, packageLocks, workspaceSymbolPlans }, cacheKey) {
  const omitted = new Set(semanticClosureOmissions(root));
  const compiler = path.join(root, "srcs/compiler"),
    planDispatch = path.join(compiler, "symbols/workspace/native-workspace-symbol-plan.mjs"),
    prebuild = path.join(compiler, "symbols/acceptance/symbols-prebuild.mjs"),
    indexLauncher = path.join(compiler, "semantic-index.mjs");
  const skippedPlans = new Set(
    workspaceSymbolPlans === undefined
      ? []
      : workspaceSymbolPlanFiles
          .filter((file) => !workspaceSymbolPlans.includes(file))
          .map((file) => path.join(compiler, file)),
  );
  const previous = !read && memo.get(cacheKey);
  if (previous) {
    let reusable = false;
    try {
      reusable = (
        await Promise.all(
          previous.observed.map(async ([file, before]) => {
            const after = await observe(file);
            return before.stable && after.stable && before.stamp === after.stamp;
          }),
        )
      ).every(Boolean);
    } catch {
      /* A removed/replaced dependency must resolve afresh and fail if needed. */
    }
    if (reusable) {
      memo.delete(cacheKey);
      memo.set(cacheKey, previous);
      return { ...structuredClone(previous.value), cache: { status: "hit", moduleReads: 0 } };
    }
    memo.delete(cacheKey);
  }
  const local = (filename) => {
    const name = path.relative(root, filename).split(path.sep).join("/");
    if (!name || name === ".." || name.startsWith("../") || path.isAbsolute(name))
      throw Error("normalization dependency escapes code root");
    return name;
  };
  const resolve = (name) => {
    if (typeof name !== "string" || !name || path.isAbsolute(name))
      throw Error("relative normalization dependency required");
    const filename = path.resolve(root, name);
    local(filename);
    return filename;
  };
  const captured = new Map(),
    observed = new Map();
  const load = async (name) => {
    if (!captured.has(name)) {
      const filename = path.join(root, name);
      if (!read) observed.set(filename, await observe(filename));
      captured.set(name, Buffer.from(await (read ? read(name) : readFile(filename))));
    }
    return captured.get(name);
  };
  const sourceEntries = [...new Set(entries)].sort();
  const result = await build({
    absWorkingDir: root,
    entryPoints: sourceEntries.map(resolve),
    outdir: path.join(root, ".unused-normalization-output"),
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    packages: "external",
    treeShaking: false,
    logLevel: "silent",
    plugins: [
      {
        name: "authenticated-normalization-inputs",
        setup(builder) {
          builder.onResolve({ filter: /(?:^|\/)task-progress(?:\.[cm]?[jt]s)?$/ }, async (args) => {
            if (args.pluginData?.observationBoundaryResolution) return;
            const resolved = await builder.resolve(args.path, {
              resolveDir: args.resolveDir,
              kind: args.kind,
              pluginData: { observationBoundaryResolution: true },
            });
            if (omitted.has(resolved.path)) return { path: resolved.path, external: true };
          });
          builder.onResolve({ filter: /(?:^|\/)semantic-index\.mjs$/ }, (args) => {
            // Prebuild calls the launcher only when invoked directly without
            // frozen inputs. Importing the prebuild producer cannot launch a
            // command or install host tooling through this edge.
            if (
              args.importer === prebuild &&
              args.kind === "dynamic-import" &&
              path.resolve(args.resolveDir, args.path) === indexLauncher
            )
              return { path: indexLauncher, external: true };
          });
          builder.onResolve({ filter: /^\.\/[^/]+\.mjs$/ }, (args) => {
            // This is the closed language dispatch. Keep its own bytes and
            // every other direct import, including direct use of a plan.
            if (args.importer !== planDispatch || args.kind !== "dynamic-import") return;
            const target = path.resolve(args.resolveDir, args.path);
            if (skippedPlans.has(target)) return { path: target, external: true };
          });
          builder.onLoad({ filter: /\.(?:[cm]?[jt]sx?|json)$/ }, async ({ path: filename }) => {
            const name = local(filename),
              contents = await load(name),
              extension = path.extname(filename);
            return {
              contents,
              resolveDir: path.dirname(filename),
              loader:
                extension === ".json"
                  ? "json"
                  : extension === ".tsx"
                    ? "tsx"
                    : extension === ".jsx"
                      ? "jsx"
                      : /\.([cm]?ts)$/.test(extension)
                        ? "ts"
                        : "js",
            };
          });
        },
      },
    ],
  });
  for (const name of Object.keys(result.metafile.inputs))
    if (!captured.has(local(path.resolve(root, name))))
      throw Error("untracked normalization module input: " + name);
  // Absolute checkout locations and generated bundle bytes never enter identity.
  const externals = [
    ...new Set(
      Object.values(result.metafile.inputs).flatMap((input) =>
        input.imports
          .filter(
            (item) =>
              item.external &&
              item.path !== indexLauncher &&
              !omitted.has(item.path) &&
              !skippedPlans.has(item.path),
          )
          .map((item) => item.path),
      ),
    ),
  ].sort();
  const effectiveLocks = externals.some((name) => !isBuiltin(name)) ? packageLocks : [];
  for (const name of [...assets, ...effectiveLocks]) {
    resolve(name);
    await load(name);
  }
  const files = [...captured]
    .map(([name, bytes]) => ({ name, sha256: digest(bytes), bytes: bytes.length }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const inputs = {
    schema: "SemanticModuleClosure/1",
    entries: sourceEntries,
    files,
    externals,
    assets: [...new Set(assets)].sort(),
    packageLocks: [...new Set(effectiveLocks)].sort(),
  };
  const value = { ...inputs, identity: keyOf(inputs) };
  if (!read) {
    // Watch containing directories too: adding a higher-priority extension or
    // package resolution file must not leave a stale resolved dependency graph.
    for (const directory of new Set([...observed.keys()].map((file) => path.dirname(file))))
      observed.set(directory, await observe(directory));
    for (const [file, before] of observed) {
      const after = await observe(file);
      if (before.stamp !== after.stamp)
        throw Error("normalization dependency changed during capture: " + local(file));
      observed.set(file, { stamp: after.stamp, stable: before.stable && after.stable });
    }
    memo.set(cacheKey, { observed: [...observed], value: structuredClone(value) });
    while (memo.size > 32) memo.delete(memo.keys().next().value);
  }
  return { ...value, cache: { status: "miss", moduleReads: files.length } };
}
