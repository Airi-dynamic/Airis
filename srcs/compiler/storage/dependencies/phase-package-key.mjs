import path from "node:path";
import { createRequire } from "node:module";
import { digest, keyOf } from "../content-identity.mjs";
import { packageLockSlice } from "./package-lock-slice.mjs";
import { frozenInventoryForSnapshot } from "./frozen-input-records.mjs";
const require = createRequire(import.meta.url);
let scanner;
// A command has more producer closures than a small fixed LRU can hold.
// Keep exactly the recipes visited by the preceding observation. A concurrent
// snapshot owns its own working set; no cache hit supplies unverified input.
const observations = new WeakMap();
const installedRecords = new WeakMap();
let latestRecipes = new Map();
function recipesFor(snapshot) {
  let recipes = observations.get(snapshot);
  if (!recipes) {
    recipes = { previous: latestRecipes, current: new Map() };
    latestRecipes = recipes.current;
    observations.set(snapshot, recipes);
  }
  return recipes;
}

function installedPackageRecords(snapshot, directory, enumerate, owned) {
  let packages;
  const read = async () => {
    const files = [...(snapshot.frozenInventory?.under(directory) ?? (await enumerate(directory)))].sort();
    const records = await Promise.all(
      files.map(async (file) => [
        path.relative(directory, file).split(path.sep).join("/"),
        await snapshot.hash(file),
      ]),
    );
    if (owned && files.some((file) => !owned.ownsRecord(snapshot.records[file]))) packages.delete(directory);
    return records;
  };
  if (!owned) return read();
  packages = installedRecords.get(snapshot);
  if (!packages) installedRecords.set(snapshot, (packages = new Map()));
  let pending = packages.get(directory);
  if (!pending) {
    pending = read().catch((error) => {
      packages.delete(directory);
      throw error;
    });
    packages.set(directory, pending);
  }
  return pending;
}

/** The complete local closure already authenticates module contents. Discover
 * its actual bare package roots with the same TS scanner used by importClosure,
 * then fingerprint their installed lock subtree. Warm unchanged closures need
 * no module reads/scans; changed modules cannot borrow an older root set. */
export async function phasePackageKey(
  root,
  snapshot,
  closure,
  lockHash,
  { installedFiles, installedInputs, virtualModules = {}, packageRoots = [] } = {},
) {
  const result = async (recipe) => {
    if (!installedFiles) return recipe.key;
    const directories = recipe.packages ?? ["node_modules"];
    // Program families often use the same installed packages. Share records
    // only within an authenticated immutable input; live and full audits read
    // through their own boundary. installedFiles is for live enumeration.
    const owned = frozenInventoryForSnapshot(snapshot, root);
    const records = [];
    for (const relative of directories) {
      const directory = path.join(root, "srcs", relative);
      const files = await installedPackageRecords(snapshot, directory, installedFiles, owned);
      records.push([relative, files]);
      installedInputs?.set(directory, files);
    }
    return keyOf("phase-installed-package-inputs/1", recipe.key, records);
  };
  const virtuals = Object.entries(virtualModules)
    .map(([name, files]) => {
      if (
        !name.includes(":") ||
        name.startsWith("node:") ||
        !Array.isArray(files) ||
        !files.length ||
        files.some((file) => !path.isAbsolute(file) || !closure.get(file))
      )
        throw Error("invalid virtual phase input: " + name);
      return [name, files.map((file) => path.relative(root, file)).sort()];
    })
    .sort(([a], [b]) => a.localeCompare(b));
  const inputs = [...closure].map(([file, value]) => [
    file,
    value,
    value?.hash ?? (value ? digest(value) : null),
  ]);
  const identity = keyOf(
    "phase-external-imports/2",
    virtuals,
    ...(packageRoots.length ? [packageRoots.slice().sort()] : []),
    inputs.map(([file, , hash]) => [path.relative(root, file), hash]),
  );
  const { previous, current } = recipesFor(snapshot);
  const known = current.get(identity) ?? previous.get(identity);
  if (known && known.lockHash === lockHash) {
    current.set(identity, known);
    return result(known.recipe);
  }
  let names = known?.names;
  if (!names) {
    const roots = new Set(packageRoots);
    for (const [file, value, hash] of inputs) {
      if (value === null || !/[.][cm]?[jt]sx?$/u.test(file)) continue;
      let specifiers;
      if (snapshot.dependencies?.packageImports)
        specifiers = await snapshot.dependencies.packageImports(file, hash);
      else {
        scanner ??= require("typescript");
        const bytes = Buffer.isBuffer(value) ? value : (await snapshot.capture(file, true)).bytes;
        if (digest(bytes) !== hash) throw Error("phase package input changed: " + file);
        specifiers = scanner
          .preProcessFile(bytes.toString("utf8"), true, true)
          .importedFiles.map((entry) => entry.fileName);
      }
      for (const name of specifiers) {
        if (name.startsWith(".") || name.startsWith("node:") || Object.hasOwn(virtualModules, name)) continue;
        if (name.startsWith("/") || name.includes(":"))
          throw Error("unsupported external phase import: " + name);
        roots.add(name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("/")[0]);
      }
    }
    names = [...roots].sort();
  }
  const file = path.join(root, "srcs/package-lock.json"),
    bytes = (await snapshot.capture(file, true)).bytes;
  if (digest(bytes) !== lockHash) throw Error("phase package lock changed");
  const projection = packageLockSlice(bytes.toString("utf8"), names);
  const recipe = {
    key: virtuals.length ? keyOf(projection, virtuals) : keyOf(projection),
    packages:
      projection.abi === "package-lock-slice/1" ? projection.packages.map(([directory]) => directory) : null,
  };
  current.set(identity, { lockHash, names, recipe });
  return result(recipe);
}
