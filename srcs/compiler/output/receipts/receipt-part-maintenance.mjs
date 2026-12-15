import path from "node:path";
import { readFile, lstat, realpath } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { receiptPartNames } from "../output-receipt.mjs";
import { enqueueOutputRetirements, drainOutputRetirements } from "../gc/output-gc-queue.mjs";
const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const queueFile = (file) => file + ".parts-gc.json";
const claims = (names) => Object.fromEntries([...names].map((name) => [name, name.slice(0, -5)]));

/** The normal receipt writer passes authenticated descriptor deltas. Enqueue
 * before replacing its accepted pointer, so an interrupted write leaks no
 * retirement intent. The newest receipt always protects resurrected parts. */
export async function queueReceiptPartRetirements(
  file,
  { generation, previousGeneration, previous, current },
) {
  return enqueueOutputRetirements({
    root: file + ".parts",
    file: queueFile(file),
    generation,
    previousGeneration,
    current: claims(current),
    retired: [...previous].filter((name) => !current.has(name)),
  });
}

/** Called by the existing maintenance worker while holding this receipt's
 * producer lock. A pending transaction retains both generations. First use
 * reconciles once; ordinary passes consume the producer's retirement delta. */
export async function maintainReceiptParts(
  file,
  { budgetMs = 2000, full = false, header, minimumBatches = 0 } = {},
) {
  if (await lstat(file + ".journal").catch(missing))
    throw Object.assign(Error("pending transaction retains receipt parts"), { code: "RETIREMENT_DEFERRED" });
  if ((await realpath(file)) !== path.resolve(file)) throw Error("redirected receipt maintenance");
  const dir = file + ".parts",
    info = await lstat(dir).catch(missing);
  if (info && (!info.isDirectory() || (await realpath(dir)) !== dir)) throw Error("redirected receipt parts");
  const bytes = header?.bytes ?? (await readFile(file)),
    state = header?.state ?? JSON.parse(bytes),
    names = receiptPartNames(state);
  return drainOutputRetirements({
    root: dir,
    file: queueFile(file),
    generation: state.generation ?? digest(bytes),
    current: claims(names),
    budgetMs,
    full,
    minimumBatches,
  });
}
