/** One view per admission pool/context, never one terminal task per tiny IO. */
import { task, progressEnabled, progressContext } from "./task-progress.mjs";
import { basename } from "node:path";
export class BudgetObservation {
  constructor() {
    this.groups = new Map();
  }
  queued(owner, bytes, options = {}) {
    if (!progressEnabled()) return null;
    const { parent, idle } = progressContext();
    let g = this.groups.get(parent);
    if (!g) {
      g = {
        parent,
        idle,
        queued: 0,
        running: 0,
        completed: 0,
        rejected: 0,
        missingCandidates: 0,
        active: new Map(),
        view: task(options.action ?? "执行资源池", {
          parent,
          kind: "phase",
          actionId: "budget.execute",
          action: options.action ?? "执行资源池",
          unit: "任务",
          object: options.object ?? `并发上限 ${owner.workers} · 容量 ${owner.memoryBytes}`,
        }),
      };
      this.groups.set(parent, g);
      g.finish = () => {
        clearTimeout(g.timer);
        g.idle?.delete(g.finish);
        // A rejected probe may be an expected miss/retry. Only its caller
        // can declare business failure; pool settlement is not that verdict.
        g.view.end("success");
        this.groups.delete(g.parent);
      };
    }
    clearTimeout(g.timer);
    g.idle?.delete(g.finish);
    g.queued++;
    g.object = options.object ?? `并发上限 ${owner.workers} · 容量 ${owner.memoryBytes}`;
    this.report(g, owner);
    return g;
  }
  admitted(g, owner, object) {
    if (!g) return;
    g.queued--;
    g.running++;
    if (object) g.object = object;
    this.report(g, owner);
  }
  settled(g, owner, error, missCodes) {
    if (!g) return;
    g.running--;
    g.completed++;
    if (error && Array.isArray(missCodes) && missCodes.includes(error.code)) g.missingCandidates++;
    else if (error) {
      g.rejected++;
      g.lastRejection = [error.code, error.syscall, typeof error.path === "string" && basename(error.path)]
        .filter((value) => typeof value === "string" && value)
        .join(" ");
    }
    this.report(g, owner);
    if (!g.queued && !g.running) {
      g.idle?.add(g.finish);
      g.timer = setTimeout(g.finish, 200);
      g.timer.unref();
    }
  }
  blocked(g, owner, reason) {
    if (g) this.report(g, owner, reason);
  }
  report(g, owner, reason) {
    g.view.update({
      completed: g.completed,
      missingCandidates: g.missingCandidates,
      rejected: g.rejected,
      lastRejection: g.lastRejection,
      running: g.running,
      pending: g.queued,
      object: g.object,
      state: g.running ? "running" : g.queued ? "waiting" : "running",
      waitingReason:
        g.running || !g.queued
          ? ""
          : (reason ??
            (owner.active >= owner.workers
              ? "等待 worker 名额"
              : owner.reserved >= owner.memoryBytes
                ? "等待内存配额"
                : "等待资源准入")),
    });
  }
}
