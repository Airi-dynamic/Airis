import { deserializeError, withDiagnosticContext } from "../../execution/diagnostics.mjs";
import { OutputSnapshot, OUTPUT_SNAPSHOT } from "../../output/output-snapshot.mjs";
import { emitProgress, progressContext } from "../../../platform/task-progress.mjs";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Persistent compiler module context. A child process, not a thread, gives
 * unexpected crashes an independent PID so the existing stale build-lock
 * recovery remains valid. Changed compiler/config epochs get fresh imports.
 * No new compilation rules live here: requests go to buildProject unchanged.
 */
export class BuildHost {
  #child = null;
  #exit = null;
  #pending = null;
  #running = null;
  #closing = null;
  #closed = false;
  #epoch;
  #sequence = 0;
  #outputs = null;
  get pid() {
    return this.#child?.pid ?? null;
  }
  constructor({
    entry = new URL("../../build.mjs", import.meta.url),
    hostFile = new URL("../../build-host-process.mjs", import.meta.url),
    execArgv = [],
    env = {},
    onLog = () => {},
    shutdownTimeoutMs = 5000,
    initialOutputs,
  } = {}) {
    this.entry = new URL(entry);
    if (this.entry.protocol !== "file:") throw Error("compiler host entry must be local");
    this.env = { ...env };
    this.hostFile = hostFile;
    this.execArgv = execArgv;
    this.onLog = onLog;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    if (initialOutputs) {
      if (
        typeof initialOutputs.receipt !== "string" ||
        !initialOutputs.receipt ||
        !(initialOutputs.snapshot instanceof OutputSnapshot)
      )
        throw Error("invalid initial compiler output snapshot");
      // This is only a reply-size hint. The child still reads and verifies its
      // own committed receipt; mismatched transactions send a complete map.
      this.#outputs = { receipt: initialOutputs.receipt, snapshot: initialOutputs.snapshot };
    }
  }
  #spawn(epoch, environment = this.env) {
    const child = fork(fileURLToPath(this.hostFile), [this.entry.href], {
      env: {
        ...process.env,
        AIRI_COMPILER_PERSISTENT: "1",
        ...environment,
        DOCS_TASK_SOCKET: "",
        DOCS_TASK_TOKEN: "",
      },
      // Do not inherit --test, --eval, --input-type or inspector ports. Resource
      // policy is supplied by the build request/environment, not parent flags.
      execArgv: this.execArgv,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.#child = child;
    this.#epoch = epoch;
    child.stdout.on("data", (chunk) => this.onLog(String(chunk), "stdout"));
    child.stderr.on("data", (chunk) => this.onLog(String(chunk), "stderr"));
    // A deferred check or a coalesced budget display can outlive its build
    // reply. Keep only the sink for tasks already shown, never the request
    // (which also owns publication data). Don't attach them to a later build.
    const visible = new Map();
    const forward = (sink, event) => {
      try {
        sink(event);
      } catch {
        /* Presentation failure is not a compiler failure. */
      }
    };
    child.on("message", (message) => {
      const pending = this.#pending;
      if (message?.type === "progress") {
        const event = message.event,
          task = visible.get(event.id),
          sink = task?.request === message.id ? task.sink : pending?.id === message.id && pending.progress;
        if (!sink) return;
        if (event.type === "begin") visible.set(event.id, { request: message.id, sink });
        if (event.type === "end") visible.delete(event.id);
        forward(sink, event);
        return;
      }
      if (!pending || message?.id !== pending.id) return;
      if (message.type === "publication") {
        Promise.resolve()
          .then(() => {
            if (!pending.publication) throw Error("compiler publication has no command owner");
            return pending.publication.request(message.operation, message.payload);
          })
          .then(
            (value) => {
              if (child.connected)
                child.send({
                  type: "publication-result",
                  id: pending.id,
                  requestId: message.requestId,
                  value,
                });
            },
            (error) => {
              if (child.connected)
                child.send({
                  type: "publication-result",
                  id: pending.id,
                  requestId: message.requestId,
                  error: { message: error.message, name: error.name, code: error.code },
                });
            },
          );
        return;
      }
      if (message.type !== "result") return;
      if (message.error) {
        const error = deserializeError(message.error);
        pending.reject(error);
      } else {
        const result = message.result;
        if (result.outputsOmitted) {
          if (!result.receipt || this.#outputs?.receipt !== result.receipt) {
            pending.reject(Error("compiler host omitted outputs of an unknown receipt"));
            return;
          }
          delete result.outputsOmitted;
          result.outputChanges = { from: result.receipt, names: [] };
        } else if (result.outputsDelta) {
          const { from, set, removed } = result.outputsDelta;
          if (!result.receipt || this.#outputs?.receipt !== from) {
            pending.reject(Error("compiler host sent outputs relative to an unknown receipt"));
            return;
          }
          delete result.outputsDelta;
          const before = this.#outputs.snapshot;
          const snapshot = before.patch(set, removed);
          result.outputChanges = {
            from,
            names: [...new Set([...Object.keys(set), ...removed])].filter(
              (file) => before.get(file) !== snapshot.get(file),
            ),
          };
          this.#outputs = { receipt: result.receipt, snapshot };
        } else if (result.receipt && result.outputs)
          this.#outputs = { receipt: result.receipt, snapshot: new OutputSnapshot(result.outputs) };
        if (result.receipt && this.#outputs?.receipt === result.receipt) {
          const snapshot = this.#outputs.snapshot;
          // Most resident consumers need only changed names. Materialize the
          // compatibility map on explicit access, with immutable old snapshots.
          Object.defineProperty(result, OUTPUT_SNAPSHOT, { value: snapshot });
          Object.defineProperty(result, "outputs", {
            enumerable: true,
            get: () => snapshot.record(),
          });
        }
        pending.resolve(result);
      }
    });
    child.on("error", (error) => this.#pending?.reject(error));
    this.#exit = new Promise((resolve) =>
      child.once("close", (code, signal) => {
        for (const [id, { sink }] of visible)
          forward(sink, { version: 1, type: "end", id, pid: child.pid, status: "cancelled" });
        visible.clear();
        if (this.#child === child) {
          this.#child = null;
          this.#pending?.reject(
            this.#pending?.abortReason ??
              withDiagnosticContext(Error(`compiler host exited (${code ?? signal}) without a result`), {
                stage: "bootstrap",
                code: "WORKER_EXIT",
              }),
          );
        }
        resolve();
      }),
    );
    return child;
  }
  async #stop() {
    const child = this.#child;
    if (!child) return;
    if (child.connected) child.send({ type: "close" });
    // Only settled requests reach this path. Broken idle cleanup must not
    // strand a failed host or block every later compiler generation.
    const term = setTimeout(() => {
      this.onLog(
        "[compiler:host-recovery] idle cleanup timed out; terminating owned compiler host\n",
        "stderr",
      );
      child.kill("SIGTERM");
    }, this.shutdownTimeoutMs);
    const kill = setTimeout(() => child.kill("SIGKILL"), this.shutdownTimeoutMs + 5000);
    term.unref();
    kill.unref();
    try {
      await this.#exit;
    } finally {
      clearTimeout(term);
      clearTimeout(kill);
    }
  }
  run({ signal, ...request } = {}, { epoch = "initial", env = this.env, publication } = {}) {
    if (this.#closed) return Promise.reject(Error("compiler host is closed"));
    if (this.#running) return Promise.reject(Error("compiler host requires serial build requests"));
    request = structuredClone(request);
    const environment = { ...env };
    const job = (async () => {
      signal?.throwIfAborted();
      if (this.#child && this.#epoch !== epoch) await this.#stop();
      if (this.#closed) throw new DOMException("compiler host closed", "AbortError");
      signal?.throwIfAborted();
      const child = this.#child ?? this.#spawn(epoch, environment);
      const id = ++this.#sequence;
      let abort, term, kill;
      try {
        return await new Promise((resolve, reject) => {
          this.#pending = {
            id,
            resolve,
            reject,
            publication,
            progress: progressContext().sink ?? emitProgress,
          };
          abort = () => {
            if (term) return;
            this.#pending.abortReason =
              signal?.reason ?? new DOMException("compiler host cancelled", "AbortError");
            if (child.connected) child.send({ type: "abort", id });
            // Explicit cancellation must not leave a CPU-heavy generation
            // running indefinitely when a worker ignores its signal. Graceful
            // cleanup gets the same bounded window as idle host shutdown.
            // Forced exits retain transaction journals for normal recovery.
            term = setTimeout(() => {
              this.onLog(
                "[compiler:host-recovery] cancellation timed out; terminating owned compiler host\n",
                "stderr",
              );
              child.kill("SIGTERM");
            }, this.shutdownTimeoutMs);
            kill = setTimeout(() => child.kill("SIGKILL"), this.shutdownTimeoutMs + 5000);
            term.unref();
            kill.unref();
          };
          this.#pending.abort = abort;
          signal?.addEventListener("abort", abort, { once: true });
          child.send(
            {
              type: "build",
              id,
              request,
              progressParent: progressContext().parent ?? process.env.DOCS_TASK_PARENT,
              outputsReceipt: this.#outputs?.receipt ?? null,
            },
            (error) => {
              if (error) reject(error);
            },
          );
        });
      } finally {
        clearTimeout(term);
        clearTimeout(kill);
        signal?.removeEventListener("abort", abort);
        this.#pending = null;
      }
    })();
    this.#running = job;
    // Clear before receipt consumers can enqueue the next request.
    return job.finally(() => {
      if (this.#running === job) this.#running = null;
    });
  }
  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    return (this.#closing = (async () => {
      this.#pending?.abort?.();
      await this.#running?.catch(() => {});
      await this.#stop();
    })());
  }
}
