/** Execution capability only. Semantic consumers do not import host policy,
 * machine discovery, resource reservations or progress queues. */
import { mapPoolCore } from "../../platform/async-map.mjs";
import { captureExecutionResources } from "./workers/capture-task-scheduler.mjs";
let provider;
export function installExecutionProvider(value) {
  if (provider && provider !== value) throw Error("execution provider already installed");
  provider = value;
}
// Uncoordinated library calls have a conservative budget. Real CLI/build
// adapters install the existing host policy; no hardware policy is copied here.
const standalone = Object.freeze({ workers: 1, io: 4, memoryBytes: 256 * 2 ** 20, compression: 1 });
export const compilerResources = () =>
  captureExecutionResources() ??
  (provider
    ? provider.compilerResources()
    : process.env.AIRI_COMPILER_RESOURCES
      ? JSON.parse(process.env.AIRI_COMPILER_RESOURCES)
      : standalone);
export const ioConcurrency = (items = Infinity) =>
  provider ? provider.ioConcurrency(items) : Math.max(1, Math.min(compilerResources().io, items));
export const cpuWorkers = ({ perWorkerBytes = 0, items = Infinity } = {}) => {
  if (provider) return provider.cpuWorkers({ perWorkerBytes, items });
  const plan = compilerResources();
  return Math.max(
    1,
    Math.min(
      plan.workers,
      perWorkerBytes > 0 ? Math.floor(plan.memoryBytes / perWorkerBytes) : Infinity,
      items,
    ),
  );
};
export const mapPool = (...args) => (provider ? provider.mapPool(...args) : mapPoolCore(...args));
export const bandwidthWorkers = (items = Infinity) =>
  provider ? provider.bandwidthWorkers(items) : Math.max(1, Math.min(1, items));
