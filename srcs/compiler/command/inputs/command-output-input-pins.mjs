/** A managed output owns its committed inputs and one current preparation.
 * Pins preserve verification inputs; they never certify output resources. */
import path from "node:path";
import { readFile, lstat, realpath, mkdir, readdir, unlink } from "node:fs/promises";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { fileStamp } from "../../storage/dependencies/file-stamp.mjs";
import { readImmutableCommandSummary } from "./command-acquisition-record.mjs";
const beneath = (base, file) => file === base || file.startsWith(base + path.sep),
  hex = (value) => /^[a-f0-9]{64}$/u.test(value ?? "");
/** A sealed release retains a build's input generation independently of live
 * output slots. This is retention only, never publication authorization. */
export async function pinReleaseCommandInputs({ root, directory, release, receipt }) {
  const scope = await storageScope(root, directory),
    pins = path.join(scope.directory, "release-pins");
  release = await realpath(release);
  const pin = {
    abi: "command-release-input-pin/1",
    origin: scope.root,
    release,
    snapshot: receipt.snapshot,
    generation: receipt.generation,
    manifest: receipt.manifest,
  };
  validateReleasePin(pin, scope);
  await mkdir(pins, { recursive: true });
  if ((await realpath(pins)) !== pins) throw Error("redirected release pin directory");
  await atomicWrite(path.join(release, "input-retention.json"), canonical(pin));
  const file = path.join(pins, digest(release) + ".json");
  await atomicWrite(file, canonical(pin));
  return { file, root: path.dirname(pin.manifest) };
}
function validateReleasePin(pin, scope, { readSummary = true } = {}) {
  if (
    pin?.abi !== "command-release-input-pin/1" ||
    pin.origin !== scope.root ||
    !hex(pin.snapshot) ||
    !hex(pin.generation) ||
    typeof pin.release !== "string" ||
    !beneath(path.join(scope.root, ".cache/releases"), pin.release) ||
    pin.release === path.join(scope.root, ".cache/releases") ||
    path.resolve(pin.release) !== pin.release ||
    typeof pin.manifest !== "string" ||
    path.dirname(path.dirname(pin.manifest)) !== scope.directory ||
    path.basename(pin.manifest) !== "command-inputs.json"
  )
    throw Error("invalid release input pin");
  if (!readSummary) return;
  const summary = readImmutableCommandSummary(pin.manifest, { root: scope.root, storage: scope.directory });
  if (summary.identity !== pin.snapshot) throw Error("release input pin snapshot differs");
}
export async function releaseCommandInputPins({ root, directory, details = false, pruneMissing = true }) {
  const scope = await storageScope(root, directory),
    pins = path.join(scope.directory, "release-pins");
  const evidence = [],
    records = [],
    result = (roots) => (details ? { roots, pins: records, evidence } : roots);
  let entries;
  try {
    entries = await readdir(pins, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return result([]);
    throw error;
  }
  if ((await realpath(pins)) !== pins) throw Error("redirected release pin directory");
  const files = entries.filter((entry) => /^[a-f0-9]{64}\.json$/u.test(entry.name));
  if (files.length > 64)
    throw Error("retained release budget exceeded; archive obsolete releases before pruning inputs");
  const retained = [];
  for (const entry of files) {
    const filename = path.join(pins, entry.name),
      pin = await readPin(filename, evidence);
    if (typeof pin.release !== "string" || entry.name !== digest(pin.release) + ".json")
      throw Error("release pin filename differs");
    validateReleasePin(pin, scope, { readSummary: false });
    let output;
    try {
      output = await lstat(pin.release);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!output) {
      if (pruneMissing) await unlink(filename);
      continue;
    }
    validateReleasePin(pin, scope);
    if (!output.isDirectory() || (await realpath(pin.release)) !== pin.release)
      throw Error("redirected release pin target");
    const retainedPin = await readPin(path.join(pin.release, "input-retention.json"), evidence);
    if (canonical(retainedPin) !== canonical(pin)) throw Error("release input retention evidence differs");
    retained.push(path.dirname(pin.manifest));
    records.push({ ...pin, output: pin.release });
  }
  return result([...new Set(retained)]);
}
async function storageScope(root, directory) {
  root = await realpath(root);
  directory = await realpath(directory);
  if (directory === root || !beneath(root, directory)) throw Error("invalid output-input pin storage");
  return { root, directory, pins: path.join(directory, "output-pins") };
}
function validPin(pin, { root, directory }) {
  if (
    pin?.abi !== "command-output-input-pin/1" ||
    pin.origin !== root ||
    !hex(pin.snapshot) ||
    !hex(pin.generation) ||
    typeof pin.output !== "string" ||
    !path.isAbsolute(pin.output) ||
    path.resolve(pin.output) !== pin.output ||
    pin.output === root ||
    pin.output === path.parse(pin.output).root ||
    beneath(directory, pin.output) ||
    beneath(pin.output, directory) ||
    typeof pin.manifest !== "string" ||
    path.basename(pin.manifest) !== "command-inputs.json" ||
    path.dirname(path.dirname(pin.manifest)) !== directory ||
    !new RegExp("^snapshot-" + pin.snapshot.slice(0, 20) + "-[A-Za-z0-9]+$", "u").test(
      path.basename(path.dirname(pin.manifest)),
    )
  )
    throw Error("invalid output-input pin identity");
}
async function readPin(file, evidence) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.size > 16384n || (await realpath(file)) !== file)
    throw Error("invalid output-input pin file");
  const bytes = await readFile(file),
    after = await lstat(file, { bigint: true });
  if (fileStamp(before) !== fileStamp(after)) throw Error("output-input pin changed during read");
  evidence?.push({ file, digest: digest(bytes) });
  return JSON.parse(bytes);
}
export async function pinOutputCommandInputs({ root, directory, receipt }) {
  const scope = await storageScope(root, directory);
  if (receipt?.abi !== "command-build/1" || receipt.compilerExit !== 0 || receipt.origin !== scope.root)
    throw Error("only successful owned command receipts can retain inputs");
  const pin = {
    abi: "command-output-input-pin/1",
    origin: receipt.origin,
    output: receipt.output,
    snapshot: receipt.snapshot,
    generation: receipt.generation,
    manifest: receipt.manifest,
  };
  validPin(pin, scope);
  if ((await realpath(pin.output)) !== pin.output || !(await lstat(pin.output)).isDirectory())
    throw Error("output-input pin requires a real output directory");
  const liveBytes = await readFile(path.join(pin.output, ".command-build.json"));
  if (liveBytes.length > 1024 * 1024) throw Error("output command receipt exceeds pin budget");
  const live = JSON.parse(liveBytes);
  for (const key of ["abi", "compilerExit", "origin", "output", "snapshot", "generation", "manifest"])
    if (live[key] !== receipt[key]) throw Error("output receipt changed before retaining inputs");
  const manifest = readImmutableCommandSummary(pin.manifest, { root: scope.root, storage: scope.directory });
  if (manifest.identity !== pin.snapshot) throw Error("output-input pin snapshot identity mismatch");
  await mkdir(scope.pins, { recursive: true });
  if ((await realpath(scope.pins)) !== scope.pins) throw Error("redirected output-input pin directory");
  const file = path.join(scope.pins, digest(pin.output) + ".json");
  const previous = await readPin(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  await atomicWrite(
    file,
    canonical({
      ...pin,
      ...(previous?.preparation?.snapshot === pin.snapshot ? { preparation: previous.preparation } : {}),
    }),
  );
  return { file, root: path.dirname(pin.manifest), snapshot: pin.snapshot };
}
/** Durable retention before output mutation. Keeping both generations is not
 * semantic admission: a failed transaction simply leaves one extra safe pin.
 * The next successful command compacts it to the committed generation. */
export async function pinTransactionCommandInputs({ root, directory, receipt, preparation }) {
  const scope = await storageScope(root, directory),
    pin = {
      abi: "command-output-input-pin/1",
      origin: root,
      output: receipt.output,
      snapshot: receipt.snapshot,
      generation: receipt.generation,
      manifest: receipt.manifest,
    };
  validPin(pin, scope);
  const summary = readImmutableCommandSummary(pin.manifest, { root: scope.root, storage: scope.directory });
  if (summary.identity !== pin.snapshot) throw Error("transaction input snapshot identity mismatch");
  await mkdir(pin.output, { recursive: true });
  if ((await realpath(pin.output)) !== pin.output || !(await lstat(pin.output)).isDirectory())
    throw Error("redirected transactional output directory");
  await mkdir(scope.pins, { recursive: true });
  if ((await realpath(scope.pins)) !== scope.pins) throw Error("redirected output-input pin directory");
  const file = path.join(scope.pins, digest(pin.output) + ".json");
  let previous;
  try {
    previous = await readPin(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const retained =
    previous?.abi === "command-output-input-pin/2" ? previous.retained : previous ? [previous] : [];
  if (
    previous?.abi === "command-output-input-pin/2" &&
    (previous.origin !== scope.root ||
      previous.output !== pin.output ||
      !Array.isArray(retained) ||
      !retained.length ||
      retained.length > 2)
  )
    throw Error("invalid preceding transaction pin");
  for (const old of retained) validPin(old, scope);
  // A failed preceding prepare may have kept a spare tree. The delivered input
  // marker identifies the actual rollback input; no newest-receipt heuristic.
  let marker;
  try {
    marker = JSON.parse(await readFile(path.join(pin.output, ".input-retention.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (marker) {
    if (marker.origin !== scope.root || marker.output !== pin.output)
      throw Error("committed input marker scope differs");
    validPin({ ...pin, ...marker, abi: "command-output-input-pin/1" }, scope);
    // An output left unpinned past the preview window has had its snapshot
    // retired; there is no rollback input to keep, as with no marker at all.
    if (!(await lstat(marker.manifest).catch(() => null))) marker = null;
    else {
      const previousSummary = readImmutableCommandSummary(marker.manifest, {
        root: scope.root,
        storage: scope.directory,
      });
      if (previousSummary.identity !== marker.snapshot)
        throw Error("committed input marker snapshot differs");
    }
  }
  const current = marker ? retained.filter((old) => old.snapshot === marker.snapshot) : retained.slice(0, 1);
  const next = [...current.filter((old) => old.snapshot !== pin.snapshot), pin],
    currentPreparation = preparation ?? previous?.preparation;
  await atomicWrite(
    file,
    canonical({
      abi: "command-output-input-pin/2",
      origin: scope.root,
      output: pin.output,
      retained: next,
      ...(currentPreparation && next.some((item) => item.snapshot === currentPreparation.snapshot)
        ? { preparation: currentPreparation }
        : {}),
    }),
  );
  return { file };
}
/** Shared protocol reader; does not confer retention or validate source bytes. */
export async function outputInputRegistrations({ root, directory }) {
  const scope = await storageScope(root, directory),
    result = [];
  const names = await readdir(scope.pins).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (names.length && (await realpath(scope.pins)) !== scope.pins)
    throw Error("redirected output-input pin directory");
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const file = path.join(scope.pins, name),
      evidence = [],
      record = await readPin(file, evidence);
    const pins = record.abi === "command-output-input-pin/2" ? record.retained : [record];
    if (!Array.isArray(pins) || !pins.length || pins.length > 2)
      throw Error("invalid transactional input retention");
    for (const pin of pins) validPin(pin, scope);
    const pin = pins.at(-1);
    if (record.preparation) {
      const preparation = record.preparation;
      if (
        preparation.version !== 1 ||
        !hex(preparation.identity) ||
        !hex(preparation.head) ||
        !hex(preparation.snapshot) ||
        typeof preparation.root !== "string" ||
        !path.isAbsolute(preparation.root) ||
        path.resolve(preparation.root) !== preparation.root
      )
        throw Error("invalid output preparation reference");
    }
    if (
      pins.some((old) => old.output !== pin.output) ||
      (record.abi === "command-output-input-pin/2" &&
        (record.output !== pin.output || record.origin !== scope.root))
    )
      throw Error("output-input pin registry identity differs");
    if (name !== digest(pin.output) + ".json") throw Error("output-input pin filename identity mismatch");
    result.push({ file, record, pins, evidence, output: pin.output });
  }
  return result;
}
export async function outputCommandInputPins({ root, directory, details = false, pruneMissing = true }) {
  const scope = await storageScope(root, directory);
  const evidence = [],
    records = [],
    result = (roots) => (details ? { roots, pins: records, evidence } : roots);
  const registrations = await outputInputRegistrations(scope);
  const retained = [];
  // Verify all pins before pruning any input tree. A missing receipt or a
  // corrupt output cannot silently release the previously registered input.
  for (const registration of registrations) {
    const { file, pins } = registration;
    evidence.push(...registration.evidence);
    const pin = pins.at(-1);
    let output;
    try {
      output = await lstat(pin.output);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    // A slot replaced by a link (e.g. `dist` handed to a registered site) holds
    // another owner's output; that owner pins its own inputs. Like a deleted
    // slot, it no longer owns these inputs.
    if ((!output || output.isSymbolicLink()) && !registration.record.preparation) {
      if (pruneMissing) await unlink(file);
      continue;
    } // Deleted output slot no longer owns inputs.
    if (output && (!output.isDirectory() || (await realpath(pin.output)) !== pin.output))
      throw Error("redirected pinned output directory");
    for (const item of pins) {
      const manifest = readImmutableCommandSummary(item.manifest, {
        root: scope.root,
        storage: scope.directory,
      });
      if (manifest.identity !== item.snapshot)
        throw Error("retained output-input snapshot identity mismatch");
      retained.push(path.dirname(item.manifest));
      records.push(item);
    }
    let marker;
    try {
      marker = await readPin(path.join(pin.output, ".input-retention.json"), evidence);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (marker) {
      if (marker.origin !== scope.root || marker.output !== pin.output)
        throw Error("committed input marker scope differs");
      validPin({ ...pin, ...marker, abi: "command-output-input-pin/1" }, scope);
      const summary = readImmutableCommandSummary(marker.manifest, {
        root: scope.root,
        storage: scope.directory,
      });
      if (summary.identity !== marker.snapshot) throw Error("committed input marker snapshot differs");
      retained.push(path.dirname(marker.manifest));
      records.push({ ...pin, ...marker });
    }
  }
  return result([...new Set(retained)]);
}
