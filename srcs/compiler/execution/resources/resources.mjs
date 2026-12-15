import { planResources, resourceConfiguration } from "./resource-plan.mjs";
import { detectHardware } from "../../../scripts/config/hardware-detection.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { hostResourceDirectory } from "./host-resource-state.mjs";
export { detectHardware } from "../../../scripts/config/hardware-detection.mjs";
export { autoProfile } from "./resource-plan.mjs";
export { PROFILE_NAMES, validateResources } from "./resource-config.mjs";

/** Host defaults are evaluated only by execution entry points. */
export function resourcePlan(config, override, hardware = detectHardware()) {
  let host;
  try {
    host = JSON.parse(readFileSync(path.join(hostResourceDirectory(), "build.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return planResources(host ?? config, override, hardware);
}
export function configureResources(profile = "auto", hardware = detectHardware(), previous) {
  return resourceConfiguration(profile, hardware, previous);
}

/** One admission budget shared by all CPU tasks, not one pool per phase. */
export async function schedule(tasks, { workers, memoryBytes }, run) {
  const results = new Array(tasks.length);
  const waiting = tasks.map((task, index) => ({ task, index, weight: Math.max(1, task.memoryBytes ?? 1) }));
  for (const { weight } of waiting)
    if (weight > memoryBytes) throw Error(`task memory estimate ${weight} exceeds budget ${memoryBytes}`);
  let active = 0,
    reserved = 0,
    failures = [];
  return new Promise((resolve, reject) => {
    const pump = () => {
      // Independent tasks continue within the same admission budget. Never
      // return partial output, and drain writers before reporting all errors.
      if (!waiting.length && active === 0) {
        failures.sort((a, b) => a.index - b.index);
        if (failures.length === 1) return reject(failures[0].error);
        if (failures.length)
          return reject(
            new AggregateError(
              failures.map((item) => item.error),
              failures[0].error.message,
            ),
          );
        return resolve(results);
      }
      while (waiting.length && active < workers) {
        // A large task waiting for memory must not hold up independent tasks
        // that fit the remaining lease. Original indexes preserve output order.
        const ready = waiting.findIndex(({ weight }) => reserved + weight <= memoryBytes);
        if (ready < 0) break;
        const { task, index, weight } = waiting.splice(ready, 1)[0];
        active++;
        reserved += weight;
        Promise.resolve()
          .then(() => run(task, index))
          .then(
            (value) => {
              results[index] = value;
            },
            (error) => {
              failures.push({ index, error });
            },
          )
          .finally(() => {
            active--;
            reserved -= weight;
            pump();
          });
      }
    };
    pump();
  });
}
