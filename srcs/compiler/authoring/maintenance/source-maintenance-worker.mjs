/** One isolated document maintenance task under the shared hardware lease. */
import { parentPort, workerData } from "node:worker_threads";
import { maintainDocument } from "./source-maintenance.mjs";
import { createSourceSession } from "../../source/metadata/source-metadata-files.mjs";

if (workerData.resourcePlan) process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(workerData.resourcePlan);
const session = await createSourceSession(workerData.root);
session.epochs = new Map(
  Object.entries(workerData.epochs ?? {}).map(([id, epoch]) => [id, Promise.resolve(epoch)]),
);
try {
  const result = await maintainDocument({ ...workerData, session, epochs: undefined });
  parentPort.postMessage({ result, metrics: session.metrics });
} finally {
  session.close();
}
