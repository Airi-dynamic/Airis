/** Explicit native variants are different semantic engines, not an upstream
 * version alias. Their resource headers are inputs too: a clangd-only build
 * does not install the clang resource directory beside its executable. */
import path from "node:path";
import { readdir, readFile, realpath, lstat } from "node:fs/promises";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { sealInputs } from "../providers/symbols-input-seal.mjs";

const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function validateNativeClangdToolchain(config = {}) {
  const native = config.nativeToolchain;
  if (native === undefined) return null;
  if (
    native?.schema !== "clangd-native-toolchain/1" ||
    typeof native.variant !== "string" ||
    !/^[a-z0-9][a-z0-9.-]+$/u.test(native.variant) ||
    typeof native.sourceCommit !== "string" ||
    !/^[a-f0-9]{40}$/u.test(native.sourceCommit) ||
    !sha(native.patchSha256) ||
    !sha(native.buildIdentity) ||
    !sha(native.resourceDigest) ||
    typeof native.resourceDirectory !== "string" ||
    !path.isAbsolute(native.resourceDirectory) ||
    typeof config.command !== "string" ||
    !path.isAbsolute(config.command) ||
    !sha(config.sha256)
  )
    throw Error("native clangd requires an explicitly locked executable, variant and resource inventory");
  if (
    native.inputs !== undefined &&
    (!Array.isArray(native.inputs) ||
      native.inputs.some(
        (input) =>
          !input ||
          !["headers", "configuration"].includes(input.role) ||
          !sha(input.digest) ||
          typeof input.directory !== "string" ||
          !path.isAbsolute(input.directory) ||
          path.resolve(input.directory) !== input.directory,
      ) ||
      new Set(native.inputs.map((input) => input.directory)).size !== native.inputs.length)
  )
    throw Error("native clangd requires exact SDK header and configuration inventories");
  return native;
}

async function resourceNames(root, prefix = "") {
  const result = [];
  for (const entry of (await readdir(path.join(root, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const name = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) result.push(...(await resourceNames(root, name)));
    else if (entry.isFile()) result.push(name);
    else throw Error("unsupported clangd resource entry: " + name);
  }
  return result;
}

export async function clangdResourceInventory(directory) {
  const root = await realpath(directory);
  if (root !== path.resolve(directory) || !(await lstat(root)).isDirectory())
    throw Error("clangd resource directory must be an exact non-symlink directory");
  const names = await resourceNames(root);
  if (!names.length) throw Error("empty clangd resource inventory");
  const files = [];
  for (const name of names) {
    const file = path.join(root, name),
      before = await lstat(file, { bigint: true });
    const hash = digest(await readFile(file)),
      after = await lstat(file, { bigint: true });
    if (
      !before.isFile() ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw Error("clangd resource changed during acquisition: " + name);
    files.push({ name, sha256: hash, bytes: Number(after.size) });
  }
  return {
    schema: "clangd-resource-inventory/1",
    root,
    files,
    digest: keyOf("clangd-resource-inventory/1", files),
  };
}

export async function prepareNativeClangdToolchain(config = {}) {
  const native = validateNativeClangdToolchain(config);
  if (!native) return null;
  if (digest(await readFile(config.command)) !== config.sha256)
    throw Error("native clangd executable differs from locked digest");
  const inventory = await clangdResourceInventory(native.resourceDirectory);
  if (inventory.digest !== native.resourceDigest)
    throw Error("native clangd resource inventory differs from locked digest");
  const inventories = [inventory];
  for (const input of native.inputs ?? []) {
    const actual = await clangdResourceInventory(input.directory);
    if (actual.digest !== input.digest)
      throw Error("native clangd SDK " + input.role + " inventory differs from locked digest");
    inventories.push(actual);
  }
  const verifyBytes = await sealInputs([
    [config.command, config.sha256],
    ...inventories.flatMap((input) =>
      input.files.map((file) => [path.join(input.root, file.name), file.sha256]),
    ),
  ]);
  const names = inventories.map((input) => input.files.map((file) => file.name));
  const verify = async (options) => {
    for (const [index, input] of inventories.entries())
      if (keyOf(await resourceNames(input.root)) !== keyOf(names[index]))
        throw Error("native clangd resource inventory changed during collection");
    await verifyBytes(options);
  };
  return {
    identity: keyOf("clangd-native-toolchain/1", native, config.sha256),
    metadata: {
      ...native,
      executableSha256: config.sha256,
      resourceFiles: names[0].length,
      ...(inventories.length > 1
        ? { sdkInputFiles: names.slice(1).reduce((count, items) => count + items.length, 0) }
        : {}),
    },
    arguments: ["--resource-dir=" + inventory.root],
    verify,
  };
}
