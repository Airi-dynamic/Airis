/** Structured observation only: never alter compiler results or cache identity. */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { sendProgress } from "./progress-transport.mjs";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Observation } from "./task-observation.mjs";
const context = new AsyncLocalStorage();
export function progressEnabled() {
  if (process.env.NODE_TEST_CONTEXT && !process.env.DOCS_TASK_TEST_EVENTS) return false;
  return Boolean(context.getStore()?.sink || process.env.DOCS_TASK_SOCKET);
}
export function currentObservation() {
  return progressContext().reporter;
}
export async function withObservationContext(sink, parent, operation, synchronous = false) {
  // Worker ports and child pipes close as soon as the operation settles.
  // Finish idle displays before returning control to the transport owner.
  const idle = new Set();
  try {
    return await context.run({ sink, parent, synchronous, idle }, operation);
  } finally {
    for (const finish of idle) finish();
  }
}
export function progressContext() {
  const value = context.getStore() ?? {},
    phase = value.phase;
  return phase && !phase.ended ? { ...value, parent: phase.id, reporter: phase, phase: undefined } : value;
}
export function setObservationPhase(phase) {
  const value = context.getStore();
  if (value) value.phase = phase;
}
export function withProgressSink(sink, parent, operation) {
  return context.run({ sink, parent }, operation);
}
export function emitProgress(event) {
  const value = { version: 1, ...event };
  const scope = progressContext();
  if (scope.sink) {
    try {
      scope.sink(value);
    } catch {
      /* Display failure must not fail work. */
    }
    return;
  }
  // Test workers exercise intentional failures; only their framework reporter
  // owns the user-visible test status. Explicit test observers still work.
  if (process.env.NODE_TEST_CONTEXT && !process.env.DOCS_TASK_TEST_EVENTS) return;
  try {
    sendProgress(value);
  } catch {
    /* Observation only; malformed fields cannot fail work. */
  }
}
export function task(label, options = {}) {
  if (typeof label === "object") {
    options = { ...label, ...options };
    label = options.label ?? options.action;
  }
  const { total = null, unit = "", parent, kind, object, waitingReason } = options;
  const id = randomUUID(),
    scope = progressContext();
  const started = performance.now();
  let ended = false,
    last = -Infinity,
    queued,
    timer;
  const send = (event) => {
    if (scope.sink) {
      try {
        scope.sink({ version: 1, ...event });
      } catch {
        /* Observation only. */
      }
    } else emitProgress(event);
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (ended || !queued) return;
    last = performance.now();
    send({ type: "update", id, ...queued });
    queued = undefined;
  };
  const enqueue = (fields) => {
    if (ended) return;
    queued = { ...queued, ...fields };
    // Worker publishers can send during synchronous computation. A worker's
    // own timer would not run until the computation has already finished.
    if (scope.synchronous || performance.now() - last >= 125) flush();
    else if (!timer) {
      timer = setTimeout(flush, 125 - (performance.now() - last));
      timer.unref();
    }
  };
  const observation = new Observation(String(label), options, enqueue, (message) =>
    taskDiagnostic(message, { code: "OBSERVATION_CONTRACT", context: String(label), level: "warning" }),
  );
  send({
    type: "begin",
    id,
    parent: parent ?? scope.parent ?? process.env.DOCS_TASK_PARENT,
    label: String(label).slice(0, 500),
    total,
    unit,
    pid: process.pid,
    kind,
    object,
    waitingReason,
    observation: observation.snapshot(),
  });
  const current = {
    id,
    get ended() {
      return ended;
    },
    update(values) {
      if (observation.legacy(values) === false) return;
      enqueue({ ...values, observation: observation.snapshot() });
    },
    current: (value, action) => observation.current(value, action),
    meter(key, options) {
      const result = observation.meter(key, options);
      observation.send();
      return result;
    },
    opaque: (reason, object) => observation.opaque(reason, object),
    phase: (label, operation, options = {}) =>
      context.run({ ...scope, parent: id }, () => withTask(label, operation, options)),
    waiting: (reason, object, operation) =>
      context.run({ ...scope, parent: id }, () =>
        withTask(
          reason,
          async (waiting) => {
            waiting.update({ state: "waiting", waitingReason: reason });
            return operation(waiting);
          },
          { kind: "wait", object, action: reason, capability: "waiting" },
        ),
      ),
    end(status = "success", values = {}) {
      if (ended) return;
      observation.legacy(values);
      flush();
      ended = true;
      send({
        type: "end",
        id,
        parent: parent ?? scope.parent ?? process.env.DOCS_TASK_PARENT,
        label: String(label).slice(0, 500),
        kind,
        pid: process.pid,
        elapsedMs: performance.now() - started,
        status,
        ...values,
        observation: observation.snapshot(),
      });
    },
  };
  return current;
}
export async function withTask(label, operation, options = {}) {
  const current = task(label, options),
    inherited = progressContext();
  try {
    const result = await context.run(
      { ...inherited, parent: current.id, reporter: current, phase: undefined },
      () => operation(current),
    );
    current.end();
    return result;
  } catch (error) {
    current.end(error?.name === "AbortError" ? "cancelled" : "failed");
    throw error;
  }
}
export function taskLog(message, { newline = true } = {}) {
  const text = String(message) + (newline ? "\n" : "");
  const scope = progressContext();
  if (!scope.sink) {
    process.stderr.write(text);
    return;
  }
  for (let at = 0; at < text.length; at += 600)
    emitProgress({ type: "log", message: text.slice(at, at + 600) });
}
export function taskDiagnostic(message, details = {}) {
  emitProgress({ type: "diagnostic", level: "error", message: String(message).slice(0, 1000), ...details });
}
export async function ensureProgress(entry, stage) {
  let sameEntry = process.argv[1] === fileURLToPath(entry);
  if (!sameEntry && process.argv[1]) {
    try {
      sameEntry = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(entry));
    } catch {
      /* Not a direct executable. */
    }
  }
  if (
    !sameEntry ||
    process.env.DOCS_TASK_SUPERVISED ||
    process.argv.includes("_serve") ||
    process.argv.some((x) => ["--help", "-h", "--version"].includes(x))
  )
    return;
  const runner = fileURLToPath(new URL("../ops/run_build_step.py", import.meta.url));
  // Portable/exported CLIs may not include repository tooling.
  if (!existsSync(runner)) return;
  const child = spawn(
    process.env.DOCS_PYTHON ?? "python3",
    [
      runner,
      "--node-runtime",
      process.execPath,
      "--stage",
      stage,
      "--",
      process.execPath,
      ...process.execArgv,
      ...process.argv.slice(1),
    ],
    { stdio: "inherit", env: process.env },
  );
  const handlers = new Map();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const handler = () => child.kill(signal);
    process.once(signal, handler);
    handlers.set(signal, handler);
  }
  const code = await new Promise((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`进度监管无法启动，继续执行原命令：${error.message}\n`);
      resolve(null);
    });
    child.once("close", (value, signal) => resolve(value ?? (signal === "SIGINT" ? 130 : 143)));
  });
  for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  if (code !== null) process.exit(code);
}

/** Count settled RPCs without wrapping, replacing or swallowing their promises. */
export function requestTracker(label) {
  let current;
  const groups = new Set();
  return {
    observe(promise, method) {
      const scope = progressContext(),
        parent = scope.parent ?? process.env.DOCS_TASK_PARENT;
      if (!current || current.parent !== parent || current.sink !== scope.sink) {
        if (current && current.pending === 0) {
          current.task.end(current.failed ? "failed" : "success");
          groups.delete(current);
        }
        current = {
          parent,
          sink: scope.sink,
          task: task(label, { unit: "请求" }),
          pending: 0,
          completed: 0,
          failed: 0,
          unsupported: 0,
          empty: 0,
        };
        groups.add(current);
      }
      const group = current;
      group.pending++;
      group.task.update({
        pending: group.pending,
        object: method,
        state: "waiting",
        waitingReason: `等待 ${group.pending} 个 ${method} 请求`,
      });
      const settled = (error, result) => {
        try {
          group.pending--;
          group.completed++;
          if (error?.lspFailure?.response?.error?.code === -32601) group.unsupported++;
          else if (error) group.failed++;
          else if (result === null || result === undefined) group.empty++;
          group.task.update({
            completed: group.completed,
            pending: group.pending,
            failed: group.failed,
            unsupported: group.unsupported,
            empty: group.empty,
            state: group.pending ? "waiting" : "running",
            waitingReason: group.pending ? `等待 ${group.pending} 个后端请求` : "",
          });
        } catch {
          /* Instrumentation cannot change the original result. */
        }
      };
      promise.then(
        (result) => settled(null, result),
        (error) => settled(error),
      );
      return promise;
    },
    close() {
      for (const group of groups) group.task.end(group.failed ? "failed" : "success");
      groups.clear();
    },
  };
}
