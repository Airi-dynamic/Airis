import path from "node:path";
import { constants } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCommand } from "../platform/process.mjs";
import wheels from "../../config/ruff-wheels.json" with { type: "json" };

const root = fileURLToPath(new URL("../..", import.meta.url));
const signals = ["SIGINT", "SIGTERM"];
const cancellation = new AbortController();
const cancel = (signal) => cancellation.abort(signal);
for (const signal of signals) process.on(signal, cancel);

async function selectRuff() {
  const available = await runCommand("python3", ["-B", "-m", "ruff", "--version"], process.env, {
    capture: true,
    signal: cancellation.signal,
  }).then(
    () => true,
    () => false,
  );
  cancellation.signal.throwIfAborted();
  if (available) return ["python3", "-B", "-m", "ruff"];

  const platform = `${process.platform}-${process.arch}`;
  const wheel = wheels[platform];
  if (!wheel) throw Error(`没有 ${platform} 的 Ruff 发行包，请在当前 Python 环境中安装 Ruff`);
  const { preparePythonWheels } =
    await import("../compiler/index/python/index-python-wheels-installation.mjs");
  const { directory } = await preparePythonWheels(root, [wheel], {
    required: ["ruff/__main__.py"],
    executables: ["ruff"],
    signal: cancellation.signal,
  });
  return [path.join(directory, "bin/ruff")];
}

try {
  const [command, ...prefix] = await selectRuff();
  cancellation.signal.throwIfAborted();
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...process.argv.slice(2)], { stdio: "inherit" });
    const forward = () => child.kill(cancellation.signal.reason);
    cancellation.signal.addEventListener("abort", forward, { once: true });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      cancellation.signal.removeEventListener("abort", forward);
      resolve(
        cancellation.signal.aborted
          ? 128 + constants.signals[cancellation.signal.reason]
          : (code ?? (signal ? 128 + constants.signals[signal] : 1)),
      );
    });
  });
} catch (error) {
  if (cancellation.signal.aborted) process.exitCode = 128 + constants.signals[cancellation.signal.reason];
  else {
    console.error(`Ruff：${error.message}`);
    process.exitCode = 1;
  }
} finally {
  for (const signal of signals) process.off(signal, cancel);
}
