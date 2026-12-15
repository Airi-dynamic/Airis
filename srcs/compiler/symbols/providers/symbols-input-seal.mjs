/** Input attestation at query checkpoint boundaries; metadata is only a change detector. */
import { stat, lstat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { nativeStat } from "../../execution/native/native-stat.mjs";
import { compilerResources, mapPool } from "../../../scripts/config/hardware.mjs";
import { semanticCheckpointTransaction } from "../../semantic/article/semantic-checkpoint-transaction.mjs";

const signature = (info) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(":");

function changedInput(entry, before, after, phase = "collection", label = "") {
  const initial = before.split(":");
  const observed = after.split(":");
  const changes = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode"].flatMap((field, index) =>
    initial[index] === observed[index] ? [] : [`${field}=${initial[index]}->${observed[index]}`],
  );
  return Error(
    `semantic input changed during ${phase}: ${entry.filename} (${label}${changes.join(", ") || "original stamp restored " + before})`,
  );
}

// The native worker returns only an index. A second stat is diagnostic: it
// cannot invalidate the worker's observation, even if the file was restored.
async function nativeMismatch(entry) {
  if (entry.hash === null)
    return Error(`semantic absent input appeared during collection: ${entry.filename}`);
  let info;
  try {
    info = await stat(entry.filename, { bigint: true });
  } catch (error) {
    return Error(
      `semantic input changed during collection: ${entry.filename} (initial ${entry.signature}, recheck ${error.code})`,
      { cause: error },
    );
  }
  return changedInput(entry, entry.signature, signature(info), "collection", "recheck ");
}

async function hashFile(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

export async function sealInputs(inputs) {
  const expected = new Map();
  for (const [filename, hash] of inputs) {
    const absolute = path.resolve(filename);
    if (expected.has(absolute) && expected.get(absolute) !== hash)
      throw Error(`semantic input has conflicting identities: ${absolute}`);
    expected.set(absolute, hash);
  }
  const entries = [...expected].map(([filename, hash]) => ({ filename, hash }));
  let batches;
  const verify = async ({ full = false } = {}) => {
    if (!full && batches) {
      await mapPool(batches, compilerResources().io, async ({ offset, records }) => {
        const changed = await nativeStat.checkSealedFiles(records);
        if (changed >= 0) throw await nativeMismatch(entries[offset + changed]);
      });
      return;
    }
    await mapPool(entries, compilerResources().io, async (entry) => {
      if (entry.hash === null) {
        try {
          await lstat(entry.filename);
        } catch (error) {
          if (error.code === "ENOENT") return;
          throw error;
        }
        throw Error(`semantic absent input appeared during collection: ${entry.filename}`);
      }
      const before = await stat(entry.filename, { bigint: true });
      if (!before.isFile()) throw Error(`semantic input is not a file: ${entry.filename}`);
      const current = signature(before);
      // Even restored bytes cannot prove the server did not observe an
      // intermediate edit. Restart this capture; content-keyed checkpoints
      // from earlier, verified boundaries remain reusable on the next run.
      if (entry.signature !== undefined && entry.signature !== current)
        throw changedInput(entry, entry.signature, current);
      if (!full && entry.signature === current) return;
      const actual = await hashFile(entry.filename);
      if (actual !== entry.hash)
        throw Error(
          `semantic input changed during collection: ${entry.filename} (sha256=${entry.hash}->${actual})`,
        );
      const after = await stat(entry.filename, { bigint: true });
      if (signature(after) !== current) throw changedInput(entry, current, signature(after), "verification");
      entry.signature = current;
    });
  };
  await verify({ full: true });
  const transaction = semanticCheckpointTransaction();
  if (transaction) {
    transaction.verifiers.add(verify);
    return async () => {
      if (transaction.failed) throw transaction.failed;
    };
  }
  // Pack only after the initial full digest check has established every stamp.
  // Keep small input sets on the portable path and full byte seals independent.
  if (entries.length >= 256 && nativeStat?.checkSealedFiles) {
    batches = [];
    for (let offset = 0; offset < entries.length; offset += 512) {
      const records = entries
        .slice(offset, offset + 512)
        .map(({ filename, signature }) => filename + "\0" + (signature ?? "") + "\0")
        .join("");
      batches.push({ offset, records: Buffer.from(records) });
    }
  }
  return verify;
}

/** Amortize metadata scans only inside an uncommitted reader capture. Every
 * persistent file checkpoint and final/full seal still verifies all inputs.
 * Failed captures discard pending records; intermediate responses are never
 * independently attested or published as a successful frozen result.
 * Large native pools must not pay O(all SDK files) metadata work every few
 * RPCs. This cadence changes only pending checks; checkpoint/full calls
 * always bypass it and preserve the original mutation/ctime contract. */
export function checkpointInputSeal(verify, interval = 256) {
  if (typeof verify !== "function" || !Number.isSafeInteger(interval) || interval < 1)
    throw Error("invalid checkpoint input seal");
  let pending = 0,
    inFlight = null,
    failed;
  return async (options = {}) => {
    if (failed) throw failed;
    // Parallel position RPCs often cross the cadence together. Share their
    // pending scan instead of concurrently walking the entire SDK inventory.
    // A persistence/full boundary must still run a fresh scan after the one
    // already in flight; it cannot inherit a weaker or earlier attestation.
    while (inFlight) {
      await inFlight;
      if (!options.full && !options.checkpoint) return;
    }
    if (failed) throw failed;
    if (options.full || options.checkpoint || ++pending >= interval) {
      pending = 0;
      const scan = Promise.resolve().then(() => verify(options));
      inFlight = scan;
      try {
        await scan;
      } catch (error) {
        failed = error;
        throw error;
      } finally {
        if (inFlight === scan) inFlight = null;
      }
    }
  };
}
