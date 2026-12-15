import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { digest, keyOf } from "../storage/content-identity.mjs";
import os from "node:os";
import { ContentStore } from "../storage/store.mjs";
import { atomicWrite } from "../storage/storage-access.mjs";
import { readImmutableCommandSummary } from "../command/inputs/command-acquisition-record.mjs";

/** Destination bookkeeping may append locators after the body was issued.
 * Its build authority remains the exact immutable stamp in the issued record. */
function destinationReferencesAdded(expected, actual) {
  try {
    const before = JSON.parse(expected),
      after = JSON.parse(actual),
      prior = before.publicationDestinations ?? {},
      refs = after.publicationDestinations;
    if (!refs || typeof refs !== "object" || Array.isArray(refs) || keyOf(prior) === keyOf(refs))
      return false;
    const registry = path.resolve(
      process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local/state"),
      "airi-docs/publications",
    );
    for (const [id, ref] of Object.entries(refs))
      if (
        !/^[a-f0-9]{64}$/u.test(id) ||
        !ref ||
        Object.keys(ref).sort().join(",") !== "file,version" ||
        ref.version !== 1 ||
        ref.file !== path.join(registry, id + ".json")
      )
        return false;
    for (const [id, ref] of Object.entries(prior)) if (keyOf(ref) !== keyOf(refs[id])) return false;
    delete before.publicationDestinations;
    delete after.publicationDestinations;
    return keyOf(before) === keyOf(after);
  } catch {
    return false;
  }
}

/** Public controls are checked against the privately issued command record.
 * Editing dist cannot establish rollback bytes or a new frozen input proof. */
export async function readPublishedCommand({ root, output, state }) {
  root = await realpath(root);
  output = await realpath(output);
  const bytes = await readFile(path.join(output, ".command-build.json")),
    receipt = JSON.parse(bytes);
  const storage = path.join(root, ".cache/command-inputs"),
    input = state.commandInputs;
  if (
    receipt.abi !== "command-build/1" ||
    receipt.compilerExit !== 0 ||
    receipt.generation !== state.generation ||
    receipt.origin !== root ||
    receipt.output !== output ||
    !input ||
    input.origin !== root ||
    input.output !== output ||
    receipt.snapshot !== input.snapshot ||
    receipt.manifest !== input.manifest ||
    typeof receipt.commandReceipt !== "string" ||
    !/^\d+-[\w-]+\.json$/u.test(receipt.commandReceipt)
  )
    throw Error("No matching issued command proof; run make build first");
  const issued = await readFile(path.join(storage, "runs", receipt.commandReceipt));
  if (digest(issued) !== digest(bytes)) throw Error("Public command receipt differs from its issued record");
  const summary = readImmutableCommandSummary(receipt.manifest, { root, storage });
  if (summary.identity !== receipt.snapshot) throw Error("Derived command frozen snapshot differs");
  const stamp = await readFile(path.join(output, ".build-stamp.json"));
  if (digest(stamp) !== receipt.stampSha256) {
    const expected =
      typeof receipt.buildStamp === "string"
        ? Buffer.from(receipt.buildStamp)
        : typeof state.artifactRoot === "string"
          ? await new ContentStore(state.artifactRoot).get(receipt.stampSha256)
          : null;
    if (!expected || digest(expected) !== receipt.stampSha256 || !destinationReferencesAdded(expected, stamp))
      throw Error("Public build stamp differs from its issued record");
  }
  return { root, output, storage, snapshotRoot: path.dirname(receipt.manifest), receipt, bytes, stamp };
}

/** Controls join the same journal as derived resources. The input snapshot is
 * unchanged; the accepted output generation and its recovery bytes advance. */
export async function prepareDerivedCommandPublication({ previous, next, output, store, kind, key }) {
  if (!previous.commandInputs) return { updates: {}, previousOutputs: {}, commitLast: [] };
  const binding = await readPublishedCommand({
    root: previous.commandInputs.origin,
    output,
    state: previous,
  });
  const receipt = {
    ...binding.receipt,
    generation: next.generation,
    commandReceipt: Date.now() + "-" + process.pid + "-" + randomUUID() + ".json",
    derived: {
      ...binding.receipt.derived,
      [kind]: { key, generation: next.generation, completedAt: new Date().toISOString() },
    },
  };
  const stamp = JSON.parse(binding.stamp);
  stamp.build.generation = next.generation;
  const stampBytes = JSON.stringify(stamp) + "\n";
  receipt.stampSha256 = digest(stampBytes);
  receipt.buildStamp = stampBytes;
  const commandBytes = JSON.stringify(receipt, null, 2) + "\n";
  await atomicWrite(path.join(binding.storage, "runs", receipt.commandReceipt), commandBytes);
  return {
    receipt,
    updates: {
      ".build-stamp.json": await store.put(stampBytes),
      ".command-build.json": await store.put(commandBytes),
    },
    previousOutputs: {
      ".build-stamp.json": await store.put(binding.stamp),
      ".command-build.json": await store.put(binding.bytes),
    },
    commitLast: [".build-stamp.json", ".command-build.json"],
  };
}
