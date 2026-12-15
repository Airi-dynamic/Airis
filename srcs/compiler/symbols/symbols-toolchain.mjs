/** Freeze and verify the complete runtime tree, including launcher dependencies and symlink targets. */
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { digest, keyOf } from "../storage/content-identity.mjs";
import { fileStamp, stableTimestamp } from "../storage/dependencies/file-stamp.mjs";

const verifiedFiles = new Map();
const maxVerifiedFiles = 65536;

async function hashBytes(file, size) {
  // Directory traversal and large reads yield to the server. For small SDK
  // sources keep the stat/read/stat observation on the collecting thread.
  if (size <= 64 * 1024) return digest(readFileSync(file));
  if (size <= 1024 * 1024) return digest(await readFile(file));
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function fileHash(file, before) {
  const stamp = fileStamp(before);
  const stable = stableTimestamp(before);
  const previous = verifiedFiles.get(file);
  if (previous) verifiedFiles.delete(file);
  if (stable && previous?.stamp === stamp) {
    verifiedFiles.set(file, previous);
    return previous.sha256;
  }
  const sha256 = await hashBytes(file, Number(before.size));
  const after = lstatSync(file, { bigint: true });
  if (!after.isFile() || fileStamp(after) !== stamp)
    throw Error(`toolchain file changed during inventory: ${file}`);
  // Verify tree membership and symlink targets on every inventory. Only the
  // digest of a previously read, stable file observation can be reused.
  if (stable) {
    verifiedFiles.set(file, { stamp, sha256 });
    if (verifiedFiles.size > maxVerifiedFiles) {
      // A fresh iterator per eviction scans the same deleted prefix.
      const oldest = verifiedFiles.keys();
      for (let i = 0; i < maxVerifiedFiles / 8; i++) verifiedFiles.delete(oldest.next().value);
    }
  }
  return sha256;
}

const resolveRoots = (roots) => Promise.all(roots.map((entry) => realpath(entry)));

export async function toolchainInventory(root, permittedRoots = [root]) {
  return scanInventory(await realpath(root), await resolveRoots(permittedRoots));
}

async function scanInventory(base, permitted) {
  const entries = [];
  async function visit(directory, prefix = "") {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const name = prefix + entry.name,
        file = path.join(directory, entry.name),
        info = lstatSync(file, { bigint: true });
      if (info.isSymbolicLink()) {
        const target = await realpath(file);
        if (!permitted.some((entry) => target === entry || target.startsWith(entry + path.sep)))
          throw Error(`toolchain link escapes the frozen runtime roots: ${file}`);
        entries.push({ path: name, link: await readlink(file) });
      } else if (info.isDirectory()) await visit(file, name + "/");
      else if (info.isFile())
        entries.push({
          path: name,
          bytes: Number(info.size),
          executable: Boolean(info.mode & 0o111n),
          sha256: await fileHash(file, info),
        });
      else throw Error(`unsupported toolchain entry: ${file}`);
    }
  }
  await visit(base);
  return { root: base, digest: keyOf(entries), files: entries };
}
/** An acquisition observes shared SDK bytes once. Each manifest still checks
 * links against its own permitted roots; collectors verify the frozen result
 * before execution. The session never survives a preparation invocation. */
export function toolchainInventorySession() {
  const observed = new Map();
  const permissions = new WeakMap();
  return async (root, permittedRoots = [root]) => {
    // freezeToolchain supplies a private immutable list per manifest. Resolving
    // all N roots for each of the N inventories dominated large Go SDKs.
    if (Object.isFrozen(permittedRoots) && !permissions.has(permittedRoots))
      permissions.set(permittedRoots, resolveRoots(permittedRoots));
    const permitted = await (permissions.get(permittedRoots) ?? resolveRoots(permittedRoots));
    const base = await realpath(root);
    if (!observed.has(base)) observed.set(base, scanInventory(base, permitted));
    const value = await observed.get(base);
    for (const file of value.files)
      if (file.link !== undefined) {
        const target = await realpath(path.join(base, file.path));
        if (!permitted.some((entry) => target === entry || target.startsWith(entry + path.sep)))
          throw Error(`toolchain link escapes the frozen runtime roots: ${path.join(base, file.path)}`);
      }
    return value;
  };
}
export async function freezeToolchain({ command, version, roots, sources, inventory = toolchainInventory }) {
  if (!sources?.length) throw Error("toolchain requires upstream provenance");
  const permitted = Object.freeze([...roots]);
  return {
    schema: 1,
    kind: "frozen-language-server-toolchain",
    command: await realpath(command),
    version,
    binarySha256: digest(await readFile(command)),
    sources,
    roots: await Promise.all(permitted.map((root) => inventory(root, permitted))),
  };
}
export async function verifyToolchain(manifest) {
  if (!manifest.roots?.length) throw Error("language server toolchain has no runtime inventory");
  const permitted = await resolveRoots(manifest.roots.map((root) => root.root));
  for (const root of manifest.roots) {
    const actual = await scanInventory(await realpath(root.root), permitted);
    if (actual.digest !== root.digest || keyOf(root.files) !== root.digest) {
      const error = Error(`language server runtime tree differs from frozen inventory: ${root.root}`);
      error.code = "FROZEN_RUNTIME_CHANGED";
      error.runtimeRoot = root.root;
      throw error;
    }
  }
  // Older generic inventories did not carry a command; their caller still
  // verifies the provider executable. When a manifest does name one, the
  // canonical binary digest must identify that exact tracked executable,
  // not a parent candidate or a second, contradictory hash field.
  if (manifest.command !== undefined) {
    if (
      typeof manifest.command !== "string" ||
      !path.isAbsolute(manifest.command) ||
      !/^[a-f0-9]{64}$/u.test(manifest.binarySha256 ?? "")
    )
      throw Error("invalid declared language server executable identity");
    const command = await realpath(manifest.command);
    const entry = manifest.roots.flatMap((root) => {
      const relative = path.relative(root.root, command).split(path.sep).join("/");
      return relative && !relative.startsWith("../") && !path.isAbsolute(relative)
        ? root.files.filter((file) => file.path === relative && file.sha256)
        : [];
    });
    if (!entry.length || entry.some((file) => file.sha256 !== manifest.binarySha256))
      throw Error("language server executable differs from canonical frozen binary digest");
  }
  return keyOf(manifest);
}

export function validateToolchainContext(manifest, snapshot, configuration) {
  const context = manifest.context;
  if (!context) return; // Generic runtime manifests remain compatible.
  if (
    context.project !== snapshot.project ||
    context.revision !== snapshot.revision ||
    context.snapshot !== snapshot.digest ||
    context.module !== (configuration.module ?? ".") ||
    context.platform !== configuration.environment?.GOOS ||
    context.arch !== configuration.environment?.GOARCH
  )
    throw Error("language server toolchain context differs from the frozen project/module/platform");
}

/** Tool-owned source inputs are admitted only from the already frozen runtime inventory. */
export function toolchainSources(manifest, inputs = []) {
  const files = {},
    externalLocations = {},
    owners = [],
    directDependencies = [];
  for (const input of inputs) {
    if (input.origin !== undefined && !/^https:\/\/[^\s]+$/u.test(input.origin))
      throw Error("invalid toolchain source provenance URL");
    if (
      !input.prefix?.startsWith("@dependencies/") ||
      input.prefix.split("/").includes("..") ||
      !input.root ||
      !input.language ||
      !input.owner?.id ||
      !input.owner.revision ||
      !Array.isArray(input.extensions)
    )
      throw Error("invalid toolchain semantic source declaration");
    const absolute = path.resolve(input.root);
    const root = manifest.roots.find(
      (entry) => absolute === entry.root || absolute.startsWith(entry.root + path.sep),
    );
    if (!root) throw Error(`semantic source is outside frozen runtime roots: ${absolute}`);
    const prefix = path.relative(root.root, absolute).split(path.sep).join("/");
    const relative = (file) => (prefix ? file.path.slice(prefix.length + 1) : file.path);
    const within = (name, base) => name === base || name.startsWith(base.replace(/\/$/u, "") + "/");
    const selected = root.files.filter(
      (file) =>
        file.sha256 &&
        (!prefix || file.path.startsWith(prefix + "/")) &&
        input.extensions.some((extension) => file.path.endsWith(extension)) &&
        !(input.excludePrefixes ?? []).some((entry) => within(relative(file), entry)),
    );
    if (!selected.length) throw Error(`toolchain semantic source selection is empty: ${absolute}`);
    for (const file of selected) {
      const suffix = prefix ? file.path.slice(prefix.length + 1) : file.path;
      const name = input.prefix.replace(/\/$/u, "") + "/" + suffix;
      if (files[name]) throw Error(`duplicate toolchain semantic source: ${name}`);
      files[name] = {
        hash: file.sha256,
        bytes: file.bytes,
        language: input.language,
        role: "dependency",
        ...((input.testPrefixes ?? []).some((entry) => within(suffix, entry)) ? { test: true } : {}),
        origin: {
          kind: "frozen-toolchain-source",
          owner: input.owner.id,
          revision: input.owner.revision,
          ...(input.origin ? { url: input.origin } : {}),
        },
      };
      externalLocations[path.join(root.root, file.path)] = name;
    }
    const ownedPrefixes = (input.ownedSubdirectories ?? []).map((entry) => {
      if (
        !entry.reason?.trim() ||
        !entry.path ||
        entry.path.startsWith("/") ||
        entry.path.split("/").some((part) => !part || part === ".." || part === ".") ||
        !selected.some((file) => within(relative(file), entry.path))
      )
        throw Error("same-project directory requires an explicit existing path and provenance reason");
      return input.prefix.replace(/\/$/u, "") + "/" + entry.path;
    });
    const owner = {
      ...input.owner,
      prefixes: [input.prefix, ...ownedPrefixes],
      dependencies: [...new Set(input.owner.dependencies ?? [])].sort(),
    };
    // One frozen SDK may supply Go declarations and their assembler targets.
    // Language selections do not create a second dependency owner or change
    // its depth. Merge only identical provenance, never competing revisions
    // or dependency graphs; duplicate files still fail above.
    const previous = owners.find((entry) => entry.id === owner.id);
    if (previous) {
      const identity = ({ prefixes, ...fields }) => fields;
      if (keyOf(identity(previous)) !== keyOf(identity(owner)))
        throw Error(`conflicting toolchain semantic owner: ${owner.id}`);
      previous.prefixes = [...new Set([...previous.prefixes, ...owner.prefixes])];
    } else owners.push(owner);
    if (input.direct && !directDependencies.includes(input.owner.id)) directDependencies.push(input.owner.id);
  }
  return { files, externalLocations, owners, directDependencies };
}
