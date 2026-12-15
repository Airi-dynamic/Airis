import { certifyFrozenInputRecords } from "./inputs.mjs";
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { readImmutableCommandManifest } from "../../command/inputs/command-acquisition-record.mjs";
import { matchingAcceptedInputDelta } from "./accepted-input-delta.mjs";
const inventoryOwners = new WeakMap();

/** Only the capture reader that issued these records can supply membership
 * alongside their hashes. A reconstructed inventory is not a frozen witness. */
export function frozenInventoryForSnapshot(snapshot, root) {
  const inventory = snapshot?.frozenInventory;
  const owner = inventoryOwners.get(inventory);
  return !snapshot?.full &&
    owner &&
    snapshot.previous === owner.records &&
    owner.root === path.resolve(root) &&
    inventory.root === owner.root
    ? owner
    : null;
}

export async function readFrozenInputs(root, previous = {}, env = process.env, { from, onFile } = {}) {
  if (!env.AIRI_COMMAND_INPUT_SNAPSHOT) return { records: previous, inventory: null, delta: null };
  const manifest = env.AIRI_COMMAND_ORIGIN
    ? readImmutableCommandManifest(env.AIRI_COMMAND_INPUT_MANIFEST, {
        root: await realpath(env.AIRI_COMMAND_ORIGIN),
        storage: path.dirname(path.dirname(env.AIRI_COMMAND_INPUT_MANIFEST)),
        identity: env.AIRI_COMMAND_INPUT_SNAPSHOT,
      })
    : JSON.parse(await readFile(env.AIRI_COMMAND_INPUT_MANIFEST, "utf8"));
  if (manifest.abi !== "command-input-snapshot/1" || manifest.identity !== env.AIRI_COMMAND_INPUT_SNAPSHOT)
    throw Error("frozen input digest proof does not match this command");
  // Prior receipts may contain the same path after a file became a link or
  // lost its current capture proof. They do not own this generation's members.
  const result = { ...previous },
    issued = new WeakSet(),
    files = [];
  for (const entry of manifest.files) {
    if (!entry.hash) continue;
    if (
      path.isAbsolute(entry.name) ||
      entry.name.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")
    )
      throw Error("unsafe frozen input name");
    const file = path.join(root, entry.name);
    files.push(file);
    onFile?.(file);
    if (!entry.cachedStamp || entry.link !== undefined) continue;
    const record = {
      hash: entry.hash,
      stamp: entry.cachedStamp,
      stable: true,
      size: Number(entry.stamp?.split(":")[2] ?? 0),
      mode: entry.mode,
    };
    issued.add(record);
    result[file] = record;
  }
  // Receipts can retain record objects from a preceding command, including
  // deleted paths. Only this manifest can authorize a stat-free digest.
  certifyFrozenInputRecords(result, issued);
  const inventory = new FrozenInputInventory(root, manifest, files.sort());
  inventoryOwners.set(
    inventory,
    Object.freeze({
      root: path.resolve(root),
      manifest,
      records: result,
      ownsRecord: (record) => issued.has(record),
    }),
  );
  return {
    records: result,
    inventory,
    delta: matchingAcceptedInputDelta(manifest.inputDelta, from, manifest.identity),
  };
}

/** Discovery uses the capture's complete file membership. No second tree walk. */
export class FrozenInputInventory {
  constructor(root, manifest, files) {
    this.root = root;
    this.manifest = manifest;
    // The capture reader already validated and resolved every hashed name.
    this._files = files;
  }
  get files() {
    return (this._files ??= this.manifest.files
      .filter((file) => file.hash)
      .map((file) => path.join(this.root, file.name))
      .sort());
  }
  get byDirectory() {
    if (!this._byDirectory) {
      this._byDirectory = new Map();
      for (const file of this.files) {
        const dir = path.dirname(file),
          names = this._byDirectory.get(dir) ?? [];
        names.push(path.basename(file));
        this._byDirectory.set(dir, names);
      }
    }
    return this._byDirectory;
  }
  under(directory) {
    const prefix = path.resolve(directory) + path.sep;
    let lo = 0,
      hi = this.files.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.files[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    const result = [];
    for (let i = lo; i < this.files.length && this.files[i].startsWith(prefix); i++)
      result.push(this.files[i]);
    return result;
  }
  documents(directory) {
    return (this.byDirectory.get(path.resolve(directory)) ?? [])
      .filter((name) => !name.startsWith(".") && name.endsWith(".md"))
      .sort((a, b) => a.localeCompare(b));
  }
  collections(source) {
    const prefix = path.resolve(source) + path.sep;
    return [...this.byDirectory.keys()]
      .filter(
        (dir) =>
          dir.startsWith(prefix) &&
          !path
            .relative(source, dir)
            .split(path.sep)
            .some((part) => part.startsWith(".")) &&
          this.documents(dir).length,
      )
      .map((dir) => path.relative(source, dir).split(path.sep).join("/"))
      .sort((a, b) => a.localeCompare(b));
  }
  configuredCollections(source) {
    return [...this.byDirectory]
      .filter(
        ([dir, names]) =>
          dir.startsWith(path.resolve(source) + path.sep) && names.includes("collection.yaml"),
      )
      .map(([dir]) => dir);
  }
}
