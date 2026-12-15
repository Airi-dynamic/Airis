import path from "node:path";
import { keyOf } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";

/** Optional work cannot overturn committed output. Each task is independently
 * persisted, so a concurrent cleanup does not overwrite another warning. */
export async function deferMaintenance(directory, kind, error, context = {}) {
  const task = {
    version: 1,
    kind,
    state: "pending",
    committed: true,
    reason: error.message,
    context,
    recordedAt: new Date().toISOString(),
  };
  console.warn(`[maintenance] committed=true; ${kind}: ${error.message}`);
  try {
    await atomicWrite(
      path.join(directory, "maintenance", keyOf(kind, context) + ".json"),
      JSON.stringify(task),
    );
  } catch (writeError) {
    console.warn(`[maintenance] unable to persist ${kind}: ${writeError.message}`);
  }
  return task;
}
