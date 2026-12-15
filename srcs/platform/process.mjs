import { task, progressEnabled, currentObservation } from "./task-progress.mjs";
import { spawn } from "node:child_process";

export function runCommand(
  command,
  args,
  env = process.env,
  { cwd, capture = false, signal, forwardSignals = false } = {},
) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const progress = progressEnabled()
      ? task(`运行 ${command}`, {
          action: `运行 ${command}`,
          object: [cwd, ...args].filter(Boolean).join(" "),
          parent: currentObservation()?.id,
          capability: "opaque",
          reason: "外部工具未提供结构化实时完成量",
        })
      : null;
    const grouped = process.platform !== "win32" && (Boolean(signal) || forwardSignals);
    const child = spawn(command, args, {
      cwd,
      env,
      detached: grouped,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let failure, killTimer;
    const send = (value) => {
      if (!child.pid) return;
      try {
        grouped ? process.kill(-child.pid, value) : child.kill(value);
      } catch (error) {
        if (error.code !== "ESRCH") failure ??= error;
      }
    };
    const terminate = () => {
      if (killTimer) return;
      send("SIGTERM");
      killTimer = setTimeout(() => send("SIGKILL"), 2000);
    };
    const abort = () => {
      failure ??= signal.reason;
      terminate();
    };
    const interrupt = () => send("SIGINT");
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    if (forwardSignals) {
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
    }
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
    }
    child.once("error", (error) => {
      failure ??= error;
    });
    // The direct child can exit while inherited pipes still have unread data.
    // `close` follows stream closure, so success and failure retain all output.
    child.once("close", (code, signal) => {
      clearTimeout(killTimer);
      // Keep acquisition locks until the child and its output pipes close.
      cleanup();
      progress?.end(code === 0 ? "success" : signal ? "cancelled" : "failed");
      if (failure) reject(failure);
      else if (code === 0) resolve({ stdout, stderr });
      else {
        const reason = signal ? `signal ${signal}` : `exit code ${code}`;
        const error = new Error(`${command} ${args.join(" ")} failed with ${reason}`);
        error.commandOutput = [stdout, stderr].filter(Boolean).join("\n").trimEnd();
        reject(error);
      }
    });
    function cleanup() {
      signal?.removeEventListener("abort", abort);
      if (forwardSignals) {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      }
    }
  });
}
