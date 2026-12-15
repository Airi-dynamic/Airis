/** Browser program memoization uses the existing compiler node/CAS store.
 * A hit proves today's source/toolchain recipe and reads every executable CAS
 * byte. It does not accept a previous producer key as an authority. */
import path from "node:path";
import { isMainThread, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { readFrozenInputs } from "../../storage/dependencies/frozen-input-records.mjs";
import { closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";
import { CompilerSession } from "../../storage/store.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";
import { clientDependencyCandidates } from "../../../platform/module-resolution.mjs";
import {
  nativeProgramFamilies,
  validNativeProgramReference,
  validNativeProgramReferences,
} from "./minimap-program-reference.mjs";
const root = fileURLToPath(new URL("../../../../", import.meta.url)),
  own = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url),
  typescript = require("typescript");
const references = new WeakMap();
export const nativeMinimapProgramReferences = (programs) => references.get(programs);
async function programInputs(provided) {
  if (provided?.frozenInventory) return provided;
  // The retained host serves successive commands. Recapture the input boundary
  // here; executable reuse belongs to the authenticated recipe/CAS below.
  const frozen = await readFrozenInputs(root),
    snapshot = new InputSnapshot(frozen.records);
  snapshot.frozenInventory = frozen.inventory;
  return snapshot;
}
async function filesUnder(directory) {
  const result = [];
  const walk = async (directory) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) result.push(file);
      else throw Error("unsupported native program package input: " + file);
    }
  };
  await walk(directory);
  return result;
}
/** esbuild discovers the nearest tsconfig, including inherited package
 * configs. Record absent nearer candidates as well as the actual JSONC chain. */
async function configurationInputs(snapshot, closure) {
  const files = new Set([path.join(root, "srcs/tsconfig.json")]);
  for (const [file, value] of closure) {
    if (
      !value ||
      !file.startsWith(path.join(root, "srcs") + path.sep) ||
      file.includes(path.sep + "node_modules" + path.sep)
    )
      continue;
    for (
      let directory = path.dirname(file);
      directory.startsWith(path.join(root, "srcs"));
      directory = path.dirname(directory)
    )
      files.add(path.join(directory, "tsconfig.json"));
  }
  const seen = new Set(),
    aliases = [],
    baseUrls = [];
  const visit = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    let hash;
    try {
      hash = snapshot.inventory?.digest(file);
      if (hash !== null) hash = await snapshot.hash(file, ["ENOENT", "ENOTDIR"]);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      hash = null;
    }
    closure.set(file, hash ? { hash } : null);
    if (!hash) return;
    const parsed = typescript.parseConfigFileTextToJson(
      file,
      (await snapshot.capture(file, true)).bytes.toString("utf8"),
    );
    if (parsed.error) throw Error("invalid native program tsconfig: " + file);
    const options = parsed.config?.compilerOptions;
    if (options?.baseUrl) baseUrls.push(path.resolve(path.dirname(file), options.baseUrl));
    if (options?.paths) aliases.push({ base: path.dirname(file), paths: options.paths });
    const extended = parsed.config?.extends;
    for (const name of extended === undefined ? [] : Array.isArray(extended) ? extended : [extended]) {
      if (typeof name !== "string") throw Error("invalid native program tsconfig extends: " + file);
      if (!name.startsWith(".") && !path.isAbsolute(name)) {
        const nameParts = name.split("/"),
          pkg = name.startsWith("@") ? nameParts.slice(0, 2).join("/") : nameParts[0];
        // Exports/resolution provenance belongs to the inherited config too.
        const manifest = path.join(root, "srcs/node_modules", pkg, "package.json");
        closure.set(manifest, { hash: await snapshot.hash(manifest) });
      }
      await visit(createRequire(file).resolve(name));
    }
  };
  for (const file of files) await visit(file);
  return { aliases, baseUrls };
}
async function familyRecipe(snapshot, descriptor) {
  const inventory = snapshot.frozenInventory;
  // Frozen command capture proves both membership and hashes, including absent
  // extension-resolution candidates. No package body reread or all-tree walk.
  if (inventory && !snapshot.inventory) {
    const files = new Set(inventory.files);
    snapshot.inventory = {
      digest(file) {
        if (file === root || file.startsWith(root + path.sep)) {
          if (!files.has(file)) return null;
          return (snapshot.records[file] ?? snapshot.previous[file])?.hash;
        }
      },
    };
  }
  snapshot.dependencies.phaseCached = true;
  const owner = await snapshot.dependencies.closure([descriptor.owner], {
    cached: true,
    inventory: Boolean(inventory),
  });
  // Full semantic keying helpers belong to the recipe; the CAS/lease adapters
  // are capabilities and actual restored bytes are verified separately.
  const tools = await snapshot.dependencies.closure(
    [
      "storage/dependencies/phase-package-key.mjs",
      "storage/dependencies/algorithm-keys.mjs",
      "storage/dependencies/inputs.mjs",
      "storage/dependencies/frozen-input-records.mjs",
      "minimap/browser/minimap-program-reference.mjs",
    ].map((name) => path.join(root, "srcs/compiler", name)),
    { cached: true, inventory: Boolean(inventory) },
  );
  const client = await snapshot.dependencies.closure(descriptor.roots, {
    client: true,
    cached: true,
    inventory: Boolean(inventory),
  });
  const closure = new Map([...owner, ...client, ...tools]);
  // Current tsconfig path aliases and baseUrl can point outside the relative
  // import graph. Follow only actual bare imports, retaining absent candidates.
  for (;;) {
    const { aliases, baseUrls } = await configurationInputs(snapshot, closure),
      candidates = [];
    for (const [file, value] of closure) {
      if (!value || !/[.][cm]?[jt]sx?$/u.test(file) || file.includes(path.sep + "node_modules" + path.sep))
        continue;
      for (const name of await snapshot.dependencies.packageImports(file, value.hash)) {
        if (name.includes(":")) continue;
        for (const base of baseUrls) candidates.push(...clientDependencyCandidates(path.resolve(base, name)));
        for (const alias of aliases)
          for (const [pattern, targets] of Object.entries(alias.paths)) {
            const [prefix, suffix] = pattern.split("*");
            const match =
              suffix === undefined ? name === pattern : name.startsWith(prefix) && name.endsWith(suffix);
            if (!match) continue;
            const middle = suffix === undefined ? "" : name.slice(prefix.length, name.length - suffix.length);
            for (const target of targets)
              for (const base of [alias.base, ...baseUrls])
                candidates.push(
                  ...clientDependencyCandidates(path.resolve(base, target.replace("*", middle))),
                );
          }
      }
    }
    const missing = [...new Set(candidates)].filter((file) => !closure.has(file));
    if (!missing.length) break;
    for (const [file, value] of await snapshot.dependencies.closure(missing, {
      client: true,
      cached: true,
      inventory: Boolean(inventory),
    }))
      closure.set(file, value);
  }

  const ordered = new Map([...closure].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const lock = await snapshot.hash(path.join(root, "srcs/package-lock.json"));
  const packages = await phasePackageKey(root, snapshot, ordered, lock, {
    installedFiles: filesUnder,
    packageRoots: ["esbuild", "typescript", ...(descriptor.packages ?? [])],
    virtualModules: descriptor.virtualModules ?? {},
  });
  return closureKey(
    root,
    ordered,
    "native-minimap-program-inputs/1",
    descriptor.family,
    await snapshot.hash(own),
    await snapshot.hash(fileURLToPath(new URL("./minimap-visual-recipe.mjs", import.meta.url))),
    await snapshot.hash(path.join(root, "srcs/tsconfig.json")),
    resolvePublicConfig(projectConfig),
    packages,
    process.version,
    process.versions.v8,
    process.platform,
    process.arch,
  );
}
async function restorePrograms(store, reference, family, recipe) {
  if (!validNativeProgramReference(reference, family) || reference.recipe !== recipe) return null;
  const rows = await Promise.all(
    Object.entries(reference.programs).map(async ([name, hash]) => {
      const bytes = await store.get(hash);
      if (!bytes || digest(bytes) !== hash) return null;
      const text = bytes.toString("utf8");
      if (!Buffer.from(text).equals(bytes)) return null;
      return [name, text];
    }),
  );
  return rows.every(Boolean) ? Object.fromEntries(rows) : null;
}
/** Only the pool's private workerData issues this command-local capability.
 * Persisted JSON refs alone cannot skip the current source/toolchain recipe. */
async function issuedPrograms(session, issued) {
  if (!issued) return null;
  if (
    isMainThread ||
    issued !== workerData?.nativeMinimapPrograms ||
    issued.kind !== "native-minimap-issued-programs" ||
    issued.version !== 1 ||
    issued.snapshot !== (process.env.AIRI_COMMAND_INPUT_SNAPSHOT ?? null) ||
    issued.sourceRoot !== root ||
    issued.artifactRoot !== session.root ||
    !validNativeProgramReferences(issued.references)
  )
    throw Error("invalid command-owned native minimap programs");
  const rows = await Promise.all(
    Object.entries(issued.references.families).map(async ([family, reference]) =>
      restorePrograms(session.store, reference, family, reference.recipe),
    ),
  );
  if (!rows.every(Boolean)) return null;
  const programs = Object.freeze(Object.assign({}, ...rows));
  references.set(programs, issued.references);
  return programs;
}
export async function cachedNativeMinimapPrograms(descriptors, { session, snapshot, issued } = {}) {
  session ??= new CompilerSession(path.join(root, projectConfig.site.buildCacheDir, "compiler", "shared"));
  const restored = await issuedPrograms(session, issued);
  if (restored) return restored;
  const providedSnapshot = snapshot;
  snapshot = await programInputs(snapshot);
  const supplied = {};
  const rows = await Promise.all(
    descriptors.map(async (descriptor) => {
      const family = descriptor.family,
        recipe = await familyRecipe(snapshot, descriptor);
      let reference = supplied[family],
        programs = await restorePrograms(session.store, reference, family, recipe);
      if (!programs) {
        const saved = await session.node(
          "native-minimap-programs",
          1,
          { family },
          { recipe },
          async () => {
            const built = await descriptor.build();
            const programs =
              typeof built === "string" ? { [nativeProgramFamilies[family][0]]: built } : built;
            if (
              Object.keys(programs).sort().join(",") !==
                nativeProgramFamilies[family].slice().sort().join(",") ||
              Object.values(programs).some((value) => typeof value !== "string")
            )
              throw Error("invalid native program builder: " + family);
            // Immutable command capture is already a complete stable input boundary.
            // Development callers recapture the complete recipe after compilation.
            if (!snapshot.frozenInventory && (await familyRecipe(new InputSnapshot(), descriptor)) !== recipe)
              throw Error("native minimap program inputs changed during compilation: " + family);
            return {
              kind: "native-minimap-programs",
              version: 1,
              family,
              recipe,
              programs: Object.fromEntries(
                await Promise.all(
                  Object.entries(programs).map(async ([name, text]) => [
                    name,
                    await session.store.put(Buffer.from(text)),
                  ]),
                ),
              ),
            };
          },
          {
            verify: (value) => validNativeProgramReference(value, family) && value.recipe === recipe,
            restore: async (value) =>
              Boolean((programs = await restorePrograms(session.store, value, family, recipe))),
          },
        );
        reference = saved.value;
        programs ??= await restorePrograms(session.store, reference, family, recipe);
        if (!programs) throw Error("native minimap program bytes unavailable: " + family);
      }
      return { family, reference, programs };
    }),
  );
  const programs = Object.freeze(Object.assign({}, ...rows.map((row) => row.programs)));
  references.set(
    programs,
    Object.freeze({
      kind: "native-minimap-program-set",
      version: 1,
      families: Object.freeze(Object.fromEntries(rows.map((row) => [row.family, row.reference]))),
    }),
  );
  if (snapshot !== providedSnapshot) snapshot.bytes.clear();
  return programs;
}
