/** Process-owned, exact snapshot pins for requests not yet committed. A dead
 * process may release its own pin; malformed/foreign records stop GC. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, lstat, realpath, mkdir, readdir, unlink } from "node:fs/promises";
import { canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { fileStamp } from "../../storage/dependencies/file-stamp-identity.mjs";
import { readImmutableCommandSummary } from "./command-acquisition-record.mjs";
import { processIsAlive } from "../../../platform/build-lock.mjs";
const pattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/u;
async function scopeFor(root, directory) {
  root = await realpath(root);
  directory = await realpath(directory);
  if (directory === root || !directory.startsWith(root + path.sep))
    throw Error("invalid pending-input pin storage");
  return { root, directory, pins: path.join(directory, "pending-pins") };
}
function validate(pin, scope) {
  if (
    pin?.abi !== "command-pending-input-pin/1" ||
    pin.origin !== scope.root ||
    !Number.isSafeInteger(pin.pid) ||
    pin.pid < 1 ||
    !/^[a-f0-9]{64}$/u.test(pin.snapshot ?? "") ||
    typeof pin.manifest !== "string" ||
    path.basename(pin.manifest) !== "command-inputs.json" ||
    path.dirname(path.dirname(pin.manifest)) !== scope.directory ||
    !new RegExp("^snapshot-" + pin.snapshot.slice(0, 20) + "-[A-Za-z0-9]+$", "u").test(
      path.basename(path.dirname(pin.manifest)),
    )
  )
    throw Error("invalid pending-input pin identity");
  const manifest = readImmutableCommandSummary(pin.manifest, { root: scope.root, storage: scope.directory });
  if (manifest.identity !== pin.snapshot) throw Error("pending-input snapshot identity mismatch");
  return path.dirname(pin.manifest);
}
export async function pinPendingCommandInputs({ root, directory, capture }) {
  const scope = await scopeFor(root, directory),
    pin = {
      abi: "command-pending-input-pin/1",
      origin: scope.root,
      pid: process.pid,
      snapshot: capture.identity,
      manifest: capture.manifestPath,
    };
  const tree = validate(pin, scope);
  await mkdir(scope.pins, { recursive: true, mode: 0o700 });
  if ((await realpath(scope.pins)) !== scope.pins) throw Error("redirected pending-input pin directory");
  const file = path.join(scope.pins, randomUUID() + ".json");
  await atomicWrite(file, canonical(pin));
  let released = false;
  return {
    file,
    root: tree,
    release: async () => {
      if (released) return;
      released = true;
      await unlink(file);
    },
  };
}
export async function pendingCommandInputPins({ root, directory, isProcessAlive = processIsAlive }) {
  const scope = await scopeFor(root, directory);
  let entries;
  try {
    entries = await readdir(scope.pins, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if ((await realpath(scope.pins)) !== scope.pins) throw Error("redirected pending-input pin directory");
  const files = entries.filter((entry) => pattern.test(entry.name));
  if (files.length > 64) throw Error("pending command input budget exceeded");
  const retained = [];
  for (const entry of files) {
    const file = path.join(scope.pins, entry.name);
    let before;
    try {
      before = await lstat(file, { bigint: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!before.isFile() || before.size > 16384n || (await realpath(file)) !== file)
      throw Error("invalid pending-input pin file");
    let bytes, after;
    try {
      bytes = await readFile(file);
      after = await lstat(file, { bigint: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (fileStamp(before) !== fileStamp(after)) throw Error("pending-input pin changed during read");
    const pin = JSON.parse(bytes),
      tree = validate(pin, scope);
    if (!isProcessAlive(pin.pid)) {
      await unlink(file);
      continue;
    }
    retained.push(tree);
  }
  return [...new Set(retained)];
}
