/** Aggregate real scheduler transitions; do not create a terminal task per leaf. */
import { task, progressEnabled } from "./task-progress.mjs";
export class GraphProgress {
  constructor(graph) {
    this.graph = graph;
    this.active = new Map();
    this.counts = { queued: 0, running: 0, waiting: 0 };
    this.completed = 0;
    this.failed = 0;
    this.scheduled = 0;
    this.waitReasons = new Map();
    this.lastReport = -Infinity;
  }
  add(id) {
    if (!progressEnabled()) return;
    this.view ??= task("并行编译", { kind: "phase", unit: "任务" });
    this.scheduled++;
    this.set(id, "queued");
    this.report(id);
  }
  set(id, state) {
    const before = this.active.get(id);
    if (before) this.counts[before]--;
    if (state) {
      this.active.set(id, state);
      this.counts[state]++;
    } else this.active.delete(id);
  }
  event(event) {
    if (!this.view) return;
    if (event.type === "admission-wait") this.waitReasons.set(event.id, event.reason);
    if (["admitted", "resumed", "completed", "failed"].includes(event.type))
      this.waitReasons.delete(event.id);
    if (event.type === "admitted" || event.type === "resumed") this.set(event.id, "running");
    else if (event.type === "waiting") this.set(event.id, "waiting");
    else if (event.type === "ready" || event.type === "resume-ready") this.set(event.id, "queued");
    else if (event.type === "completed" || event.type === "failed") {
      this.set(event.id, null);
      this.completed++;
      if (event.type === "failed") this.failed++;
    }
    this.report(event.id);
  }
  report(object) {
    this.object = object;
    // Aggregate scheduler facts immediately, but format presentation only at
    // its real publication cadence. task.update's downstream throttle runs
    // after Observation.snapshot, so calling it per leaf still allocates.
    if (this.reportTimer) return;
    const remaining = 125 - (performance.now() - this.lastReport);
    if (remaining > 0) {
      this.reportTimer = setTimeout(() => {
        this.reportTimer = undefined;
        try {
          this.flushReport();
        } catch {
          /* Observation only. */
        }
      }, remaining);
      this.reportTimer.unref();
    } else this.flushReport();
  }
  flushReport() {
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.lastReport = performance.now();
    const { queued, running, waiting } = this.counts;
    const reason =
      this.waitReasons.values().next().value ?? (queued ? "等待依赖准入" : "等待子任务或外部产物");
    this.view.update({
      completed: this.completed,
      failed: this.failed,
      scheduled: this.scheduled,
      pending: queued + waiting,
      running,
      queued,
      waiting,
      object: this.object,
      detail: `已发现 ${this.scheduled} 项 · 运行 ${running} · 排队 ${queued} · 挂起 ${waiting}`,
      state: running ? "running" : "waiting",
      waitingReason: running ? "" : queued || waiting ? reason : "当前任务已完成，等待流水线收尾",
      cpu: this.graph.cpu,
      memoryBytes: this.graph.memory,
    });
  }
  close() {
    if (!this.view) return;
    this.flushReport();
    this.view.update({ total: this.scheduled, completed: this.completed });
    this.view.end(this.graph.failure || this.graph.errors.length ? "failed" : "success");
  }
}
