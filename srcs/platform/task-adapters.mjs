/** Attach to existing execution boundaries; never create a second scheduler. */
import { task, progressEnabled, currentObservation } from "./task-progress.mjs";
export function objectName(value, index = 0) {
  if (typeof value === "string") return value;
  for (const key of ["sourcePath", "name", "file", "id", "key"])
    if (typeof value?.[key] === "string") return value[key];
  return `第 ${index + 1} 项`;
}
export function batchObservation(total, options = {}) {
  if (!progressEnabled() || options === false) return null;
  const current = task(options.action ?? "处理并发批次", {
    action: options.action ?? "处理并发批次",
    kind: "phase",
    object: options.object ?? "执行批次",
    parent: options.parent ?? currentObservation()?.id,
    capability: "measured",
  });
  const meter = current.meter("processed", { unit: options.unit ?? "项", total });
  const active = new Map();
  let failed = 0,
    completed = 0,
    last = -Infinity;
  const publish = (force = false) => {
    if (!force && performance.now() - last < 125) return;
    last = performance.now();
    current.current([...active.values()].slice(0, 3).join("、") || options.object || "批次结算");
    meter.set(completed);
    current.update({ failed, running: active.size });
  };
  return {
    enter(value, index) {
      let name;
      try {
        name = (options.name ?? objectName)(value, index);
      } catch {
        name = `第 ${index + 1} 项`;
      }
      active.set(index, name);
      publish();
      let settled = false;
      return (error) => {
        if (settled) return;
        settled = true;
        active.delete(index);
        if (error) failed++;
        completed++;
        publish();
      };
    },
    end(error) {
      publish(true);
      current.end(error || failed ? "failed" : "success");
    },
  };
}
