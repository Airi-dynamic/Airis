import path from "node:path";
import { RESOURCE_DIRECTORIES, resourceDirectories } from "../../scripts/config/resource-layout.mjs";
import { readdirSync, lstatSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readVersionState,
  writeVersionStamp,
  versionText,
  resourceDeclarations,
} from "../../scripts/config-runtime.mjs";
import { globExpression } from "../symbols/local-source-glob.mjs";
import { runCommand } from "../../platform/process.mjs";
import { fileStamp, stableTimestamp } from "../storage/dependencies/file-stamp.mjs";
import { readAcquisitionManifest } from "./inputs/command-acquisition-record.mjs";
import {
  commandInputExclusions,
  excludedCommandInput,
  ignoredInputName,
} from "./inputs/command-input-scope.mjs";
import { invalidateInputObservation } from "./inputs/command-input-observation.mjs";
import { prepareNativeStat } from "../execution/native/native-stat.mjs";
const docsRoots = [
  "srcs",
  "make",
  "licenses",
  "Makefile",
  "project.yaml",
  "config/public",
  "config/bootstrap.json",
];
const contentRoots = [
  "docs",
  "assets",
  ...Object.values(RESOURCE_DIRECTORIES),
  "config/source-objects",
  "config/source-locks",
  "symbols.lock.json",
];
const skip = new Set([
  "node_modules",
  "__pycache__",
  ".git",
  ".cache",
  "dist",
  "attic",
  ".astro",
  ".astro-dev",
  ".audit",
  ".ruff_cache",
]);
// Files a local source declaration excludes are that owner's build products.
// Whoever declares the source decides them; the framework names no site files.
const declaredExclusions = new Map();
function localSourceExclusions(root) {
  const stamp = resourceDirectories(root, "sources")
    .map((directory) => lstatSync(directory, { throwIfNoEntry: false })?.mtimeMs ?? "-")
    .join(":");
  const known = declaredExclusions.get(root);
  if (known?.stamp !== stamp) {
    const rules = [];
    for (const [, source] of resourceDeclarations(root, "sources"))
      if (source?.kind === "local" && typeof source.path === "string" && source.exclude?.length)
        rules.push({
          base: source.path.replace(/\/+$/u, "") + "/",
          excludes: source.exclude.map(globExpression),
        });
    declaredExclusions.set(root, { stamp, rules });
    return rules;
  }
  return known.rules;
}
// These files are generated per machine, not shared version inputs. The
// compiler may still capture them where an actual local workflow needs them.
function generatedVersionInput(declared, name) {
  return (
    ["docs/playground", "assets/symbol-dependencies/.local", "assets/source-bundles"].some(
      (base) => name === base || name.startsWith(base + "/"),
    ) ||
    /^(?:assets|srcs\/playground\/examples)\/.*\/target(?:\/|$)/u.test(name) ||
    declared.some(
      ({ base, excludes }) =>
        name.startsWith(base) && excludes.some((rule) => rule.test(name.slice(base.length))),
    )
  );
}
const cache = new Map();
const seededRoots = new Set();
function seedFrozenDigests(root) {
  if (seededRoots.has(root)) return;
  seededRoots.add(root);
  // The previous command already authenticated these bytes. Reuse its digest
  // only under the same complete live-file stamp, never its aggregate version.
  // Directory enumeration still discovers additions/deletions on every call.
  let proof;
  try {
    proof = readAcquisitionManifest(path.join(root, ".cache/command-inputs/last-acquisition.json"), { root });
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "INVALID_ACQUISITION_PROOF"].includes(error.code) ||
      error instanceof SyntaxError
    )
      return;
    throw error;
  }
  if (proof?.abi !== "command-input-snapshot/1" || proof.origin !== root || !Array.isArray(proof.files))
    return;
  const declared = localSourceExclusions(root);
  for (const f of proof.files) {
    if (
      typeof f.name !== "string" ||
      path.isAbsolute(f.name) ||
      f.name.split(/[\\/]/u).some((p) => !p || p === "." || p === "..") ||
      ![...docsRoots, ...contentRoots].some((base) => f.name === base || f.name.startsWith(base + "/")) ||
      f.name.split("/").some((part) => skip.has(part)) ||
      generatedVersionInput(declared, f.name) ||
      !f.stable ||
      typeof f.hash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(f.hash) ||
      typeof f.stamp !== "string" ||
      !/^\d+:\d+:\d+:-?\d+:-?\d+$/u.test(f.stamp) ||
      f.link !== undefined
    )
      continue;
    const file = path.join(root, f.name);
    if (!cache.has(file)) cache.set(file, { stamp: f.stamp, hash: f.hash, stable: true, frozen: true });
  }
}
let publicProof;
export function prepareCommandEnvironment(root) {
  const bootstrap = JSON.parse(readFileSync(path.join(root, "config/bootstrap.json"), "utf8"));
  const actual = process.versions.node.split(".").map(Number),
    required = bootstrap.nodeVersion.split(".").map(Number);
  const difference = actual.findIndex((n, i) => n !== required[i]);
  if (difference >= 0 && actual[difference] < required[difference])
    throw Error(
      `build requires Node >= ${bootstrap.nodeVersion}; run make build ACTION=install to prepare the runtime`,
    );
  prepareNativeStat();
  const output = path.join(root, "srcs/src/shared/public-config.generated.ts");
  const identity = publicConfigFingerprint(root, [
    "config/public",
    "srcs/src/shared/runtime-defaults.mjs",
    "srcs/scripts/generate-public-config.mjs",
    "srcs/scripts/generate-dsl-glyphs.mjs",
    "srcs/src/assets/dsl",
    "srcs/src/shared/dsl/dsl-glyph-names.mjs",
    "srcs/src/shared/dsl/dsl-glyphs.generated.mjs",
    "srcs/scripts/config-runtime.mjs",
    "srcs/scripts/portal/portal-identity.mjs",
    "srcs/package-lock.json",
  ]);
  const current = lstatSync(output, { bigint: true, throwIfNoEntry: false });
  if (publicProof?.identity === identity && current && publicProof.stamp === fileStamp(current)) return;
  execFileSync(process.execPath, [path.join(root, "srcs/scripts/generate-public-config.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
  publicProof = { identity, stamp: fileStamp(lstatSync(output, { bigint: true })) };
}
// Public config generation reads only these named inputs. The build version
// itself comes from Git and the publication authority below.
function publicConfigFingerprint(root, roots) {
  root = path.resolve(root);
  const excludedPaths = commandInputExclusions();
  seedFrozenDigests(root);
  const declared = localSourceExclusions(root);
  const result = createHash("sha256");
  const visit = (absolute, relative, knownInfo) => {
    if (
      excludedCommandInput(relative, excludedPaths) ||
      ignoredInputName(path.basename(relative)) ||
      generatedVersionInput(declared, relative)
    )
      return;
    const s = knownInfo ?? lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
    if (!s) return;
    if (s.isDirectory()) {
      const names = readdirSync(absolute).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
        directories = [];
      for (const name of names) {
        if (excludedCommandInput(relative + "/" + name, excludedPaths)) continue;
        const info = lstatSync(path.join(absolute, name), { bigint: true });
        if (info.isDirectory()) {
          if (!skip.has(name)) directories.push(name);
        } else if (info.isFile()) visit(path.join(absolute, name), relative + "/" + name, info);
      }
      for (const name of directories) visit(path.join(absolute, name), relative + "/" + name);
      return;
    }
    if (!s.isFile()) return;
    const current = fileStamp(s),
      known = cache.get(absolute);
    let hash;
    if (known?.stable && known.stamp === current && (!known.frozen || stableTimestamp(s))) hash = known.hash;
    else {
      const bytes = readFileSync(absolute);
      hash = createHash("sha256").update(bytes).digest("hex");
      if (fileStamp(lstatSync(absolute, { bigint: true })) !== current)
        throw Error("version input changed while reading: " + relative);
      cache.set(absolute, { stamp: current, hash, stable: stableTimestamp(s) });
    }
    result.update(relative + " " + hash + "\n");
  };
  for (const name of [...roots].sort()) visit(path.join(root, name), name);
  return result.digest("hex");
}
/** Freeze the same Git-derived version for the compiler and the publication authority. */
export async function prepareCommandVersion(root, { inputWitness, authority } = {}) {
  const state = readVersionState(root);
  if (authority) {
    const { publicationPython } = await import("../publication/delivery/publication-python.mjs");
    const python = await publicationPython(root);
    const args = [path.join(root, "srcs/ops/version.py"), "authorize", JSON.stringify(state)];
    if (authority === "read") args.push("--dry-run");
    try {
      await runCommand(
        python,
        args,
        { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        { cwd: root, capture: true },
      );
    } catch (error) {
      throw Error(error.commandOutput || error.message, { cause: error });
    }
  }
  const changed = writeVersionStamp(root, state);
  if (changed) {
    invalidateInputObservation(inputWitness);
    console.log(`[version] ${versionText(state)}${state.dirty ? " · 含未提交改动" : ""}`);
  }
  return {
    changed,
    version: versionText(state),
    inputWitness: changed ? undefined : inputWitness,
    inputObservation: { source: authority ? "bucket" : "git" },
  };
}
