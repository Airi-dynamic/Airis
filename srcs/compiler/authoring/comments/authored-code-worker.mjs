/** Same deferred queue and proof store, an independent pure author implementation. */
import { parentPort, workerData } from "node:worker_threads";
import { withWorkerObservation, workerObservationFinal } from "../../../platform/worker-observation.mjs";
import { withTask } from "../../../platform/task-progress.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { auditAuthoredCode } from "./authored-code-check.mjs";
process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(workerData.resourcePlan);
const metrics = {};
try {
  const sources = await withWorkerObservation(workerData.observation, () =>
    withTask(
      "检查作者代码",
      () =>
        auditAuthoredCode(workerData.markdown, {
          admittedSyntax: workerData.admittedSyntax,
          onWork: (counts) => {
            for (const [key, count] of Object.entries(counts)) metrics[key] = (metrics[key] ?? 0) + count;
          },
        }),
      { object: workerData.document, action: "检查作者代码" },
    ),
  );
  parentPort.postMessage({
    sources,
    metrics,
    observationFinal: workerObservationFinal(workerData.observation),
  });
} catch (error) {
  parentPort.postMessage({
    error: serializeError(error),
    observationFinal: workerObservationFinal(workerData.observation),
  });
}
