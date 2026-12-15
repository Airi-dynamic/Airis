/** 分阶段计时：把一次构建拆成可归因的耗时，只观测、不改控制流。 */
import { performance } from "node:perf_hooks";

/* phase 量异步段的墙钟；timeSync 量同步段的累计——同一个名字调用多次（例如并发池里
   每页一次）会累加，得到的正是「这一步总共吃掉多少 CPU」。两者都在 finally 里记账，
   于是抛出的阶段照样留下耗时，不会因为提前失败而让整段变成零。
   放在独立模块而不是脚本里，是为了能被子进程脚本与本仓库的单测同时 import。 */
export function createPhaseTimers() {
  const phases = {};
  const syncs = {};
  const add = (record, name, started) => {
    record[name] = (record[name] ?? 0) + (performance.now() - started);
  };
  return {
    async phase(name, task) {
      const started = performance.now();
      try {
        return await task();
      } finally {
        add(phases, name, started);
      }
    },
    timeSync(name, task) {
      const started = performance.now();
      try {
        return task();
      } finally {
        add(syncs, name, started);
      }
    },
    phases,
    syncs,
    /** 稳定顺序的汇总串；空记录返回空串，调用方据此决定要不要打这一行。 */
    summarize(record = phases) {
      return Object.entries(record)
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([name, ms]) => `${name} ${(ms / 1000).toFixed(2)}s`)
        .join(" · ");
    },
  };
}
