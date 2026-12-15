/** Private Vue compiler context. Never resolve project metadata through docs' node_modules. */
import { cp, lstat, mkdir, readFile, realpath, symlink } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { toolchainInventory, toolchainSources } from "../symbols-toolchain.mjs";

export const VUE_CONTEXT_ABI = "private-frozen-vue-context/1";
const within = (file, root) => file === root || file.startsWith(root + path.sep);

export async function prepareVueContext({ workspace, state, snapshot, configuration, manifest }) {
  const packageFile = snapshot.files["package.json"];
  if (!packageFile || !snapshot.files["tsconfig.json"])
    throw Error("Vue requires frozen package.json and tsconfig.json compiler context");
  const packageBytes = await readFile(path.join(workspace, "package.json"));
  if (digest(packageBytes) !== packageFile.hash) throw Error("Vue package context changed");
  const project = JSON.parse(packageBytes);
  const declared = project.dependencies?.vue ?? project.devDependencies?.vue;
  // A range alone cannot select a reproducible project dependency. Until a
  // reviewed package-lock adapter exists, require an explicit frozen version.
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(declared ?? ""))
    throw Error("Vue compiler context requires an exact frozen project dependency version");
  const command = path.resolve(configuration.server.command);
  const root = manifest.roots.find(
    (entry) =>
      within(command, entry.root) &&
      entry.files.some((file) => file.path === "node_modules/vue/package.json"),
  );
  if (!root) throw Error("Vue package resolution is not covered by the configured frozen server runtime");
  const runtimePackage = root.files.find((file) => file.path === "node_modules/vue/package.json");
  const runtimeBytes = await readFile(path.join(root.root, runtimePackage.path));
  if (digest(runtimeBytes) !== runtimePackage.sha256) throw Error("Frozen Vue package metadata changed");
  const version = JSON.parse(runtimeBytes).version;
  if (version !== declared) throw Error(`Vue project/runtime dependency mismatch: ${declared} / ${version}`);
  const runtime = path.join(state, "vue-runtime");
  await mkdir(state, { recursive: true });
  if (
    !(await lstat(runtime).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    }))
  )
    await cp(root.root, runtime, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
  if ((await lstat(runtime)).isSymbolicLink()) throw Error("Vue private runtime must not be a symlink");
  const permitted = [runtime, ...manifest.roots.map((entry) => entry.root)];
  const generatedPrefix = "node_modules/.vue-global-types/";
  const inspect = async () => {
    const inventory = await toolchainInventory(runtime, permitted);
    const ordinary = inventory.files.filter((file) => !file.path.startsWith(generatedPrefix));
    if (keyOf(ordinary) !== root.digest || keyOf(root.files) !== root.digest)
      throw Error("Vue private compiler runtime differs from its frozen source inventory");
    return inventory;
  };
  const initial = await inspect();
  const modules = path.join(workspace, "node_modules"),
    target = path.join(runtime, "node_modules");
  const link = await lstat(modules).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!link) await symlink(target, modules);
  else if (!link.isSymbolicLink() || (await realpath(modules)) !== target)
    throw Error("Vue project node_modules is not the owned private compiler runtime");
  const require = createRequire(command);
  const tsdk = configuration.initializationOptions?.typescript?.tsdk;
  const ts = require(tsdk ? path.join(tsdk, "typescript.js") : "typescript");
  const parserFile = require.resolve("@vue/language-core/lib/utils/ts.js");
  const generatorFile = require.resolve("@vue/language-core/lib/codegen/globalTypes.js");
  const parser = require(parserFile);
  const writes = new Map();
  const generatedDirectory = path.join(target, ".vue-global-types");
  const existingGenerated = await lstat(generatedDirectory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existingGenerated?.isSymbolicLink())
    throw Error("Vue generated source directory must not be a symlink");
  let writeFailure;
  const parsed = parser.createParsedCommandLine(
    ts,
    {
      ...ts.sys,
      writeFile: (filename, text) => {
        try {
          const requested = path.resolve(filename);
          const absolute = within(requested, modules)
            ? path.join(target, path.relative(modules, requested))
            : requested;
          if (!within(absolute, path.join(runtime, "node_modules/.vue-global-types")))
            throw Error("Vue generated source escaped private compiler context");
          // Detect an altered checkpoint before upstream overwrites it.
          if (existsSync(absolute) && digest(readFileSync(absolute)) !== digest(text))
            throw Error("Vue generated source differs from its pinned compiler/configuration");
          mkdirSync(path.dirname(absolute), { recursive: true });
          if (!existsSync(absolute)) writeFileSync(absolute, text, { flag: "wx" });
          writes.set(path.relative(runtime, absolute), digest(text));
        } catch (error) {
          writeFailure = error;
          throw error;
        }
      },
    },
    path.join(workspace, "tsconfig.json"),
  );
  if (writeFailure) throw writeFailure; // Upstream parser catches exceptions.
  const expectedTarget = Number(version.split(".").slice(0, 2).join("."));
  if (parsed.vueOptions.target !== expectedTarget || !parsed.vueOptions.__setupedGlobalTypes || !writes.size)
    throw Error("Vue parser did not establish the exact private project compiler context");
  const inventory = await inspect();
  const generated = inventory.files.filter((file) => file.path.startsWith(generatedPrefix));
  if (
    generated.length !== writes.size ||
    generated.some((file) => !file.sha256 || writes.get(file.path) !== file.sha256) ||
    initial.files.some(
      (file) => file.path.startsWith(generatedPrefix) && writes.get(file.path) !== file.sha256,
    )
  )
    throw Error("Vue private context contains an unowned or changed generated source");
  const provenance = {
    abi: VUE_CONTEXT_ABI,
    snapshot: snapshot.digest,
    packageSha256: packageFile.hash,
    configSha256: snapshot.files["tsconfig.json"].hash,
    version,
    target: parsed.vueOptions.target,
    runtimeSource: { root: root.root, digest: root.digest },
    runtime,
    parser: { path: parserFile, sha256: digest(await readFile(parserFile)) },
    generator: { path: generatorFile, sha256: digest(await readFile(generatorFile)) },
    generated,
  };
  const input = {
    root: path.join(runtime, "node_modules"),
    prefix: "@dependencies/vue-project-runtime",
    language: "typescript",
    owner: { id: "vue-project-runtime", revision: keyOf(provenance), dependencies: [] },
    direct: true,
    extensions: [".d.ts", ".d.mts"],
    excludePrefixes: ["typescript"],
    origin: manifest.sources[0].url,
    ownedSubdirectories: [
      ...new Set(
        inventory.files
          .filter(
            (file) =>
              /\.d\.(?:ts|mts)$/u.test(file.path) &&
              file.path.includes("/node_modules/", "node_modules/".length),
          )
          .map((file) => {
            const suffix = file.path.slice("node_modules/".length);
            const index = suffix.lastIndexOf("/node_modules/") + "/node_modules/".length;
            const parts = suffix.slice(index).split("/");
            return suffix.slice(0, index) + parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
          }),
      ),
    ].map((entry) => ({
      path: entry,
      reason: "Exact nested package in the same frozen private Vue runtime inventory",
    })),
  };
  const inputs = toolchainSources({ roots: [inventory] }, [input]);
  // Keep both exact spellings for returned locations, but choose the real
  // runtime path as the primary query identity. The last name->path wins in
  // the native source map; never query an unregistered symlink document.
  for (const [absolute, name] of Object.entries(inputs.externalLocations)) {
    delete inputs.externalLocations[absolute];
    inputs.externalLocations[path.join(modules, path.relative(target, absolute))] = name;
    inputs.externalLocations[absolute] = name;
  }
  for (const file of Object.values(inputs.files))
    if (file.origin && file.hash && generated.some((entry) => entry.sha256 === file.hash))
      file.origin = {
        ...file.origin,
        kind: "generated-language-service-source",
        generator: keyOf(provenance),
      };
  const verify = async () => {
    const current = await inspect();
    if (current.digest !== inventory.digest || (await realpath(modules)) !== target)
      throw Error("Vue private compiler context changed during semantic collection");
  };
  return {
    inputs,
    provenance,
    critical: [
      [parserFile, provenance.parser.sha256],
      [generatorFile, provenance.generator.sha256],
      [path.join(runtime, runtimePackage.path), runtimePackage.sha256],
      ...generated.map((file) => [path.join(runtime, file.path), file.sha256]),
    ],
    verify,
  };
}
