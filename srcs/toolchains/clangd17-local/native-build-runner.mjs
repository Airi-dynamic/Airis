/** One source-regeneration process tree owns one bounded host lease. Python
 * children inherit its process group and pipes; close joins all output writers
 * before cancellation can release that lease. */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, rename, chmod, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { acquireHostMemory } from "../../compiler/execution/resources/host-memory-budget.mjs";
import { acquireBuildLock } from "../../platform/build-lock.mjs";
import { digest } from "../../compiler/storage/content-identity.mjs";
export async function runNativeSourceBuild({
  workspace,
  directory,
  script,
  reportFile,
  purpose,
  requestedBytes,
  minimumBytes,
  maxJobs = 4,
  bytesPerJob = 2 ** 30,
  environment = process.env,
  signal,
}) {
  signal?.throwIfAborted();
  await mkdir(directory, { recursive: true });
  const release = await acquireBuildLock(path.join(directory, "build.lock"));
  let memory, child, log;
  const abort = new AbortController();
  const cancel = () => {
    abort.abort();
    if (child)
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    memory = await acquireHostMemory({ requestedBytes, minimumBytes, purpose, scope: directory });
    abort.signal.throwIfAborted();
    const jobs = Math.max(1, Math.min(maxJobs, Math.floor((memory.bytes - 2 ** 30) / bytesPerJob)));
    const source = await readFile(script),
      scriptDigest = digest(source);
    const javascript = path.extname(script) === ".mjs";
    const frozenScript = path.join(directory, "recipes", scriptDigest + (javascript ? ".mjs" : ".py"));
    await mkdir(path.dirname(frozenScript), { recursive: true });
    if (
      digest(
        await readFile(frozenScript).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return Buffer.alloc(0);
        }),
      ) !== scriptDigest
    ) {
      const temporary = frozenScript + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, source, { flag: "wx" });
        await chmod(temporary, 0o444);
        await rename(temporary, frozenScript);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    log = createWriteStream(path.join(directory, "build.log"), { flags: "a" });
    const code = await new Promise((resolve, reject) => {
      child = spawn(javascript ? process.execPath : "python3", [frozenScript, workspace, String(jobs)], {
        cwd: workspace,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...environment, GIT_CEILING_DIRECTORIES: path.dirname(directory) },
      });
      child.stdout.on("data", (bytes) => log.write(bytes));
      child.stderr.on("data", (bytes) => log.write(bytes));
      const progress = setInterval(
        () =>
          console.log(
            "[" + purpose + "] rebuilding original inputs; log=" + path.join(directory, "build.log"),
          ),
        30000,
      );
      child.once("error", (error) => {
        clearInterval(progress);
        child = null;
        reject(error);
      });
      child.once("close", (code) => {
        clearInterval(progress);
        child = null;
        resolve(code);
      });
    });
    abort.signal.throwIfAborted();
    if (code !== 0) throw Error(purpose + " failed; inspect " + path.join(directory, "build.log"));
    if (digest(await readFile(frozenScript)) !== scriptDigest)
      throw Error("native source execution recipe changed during build");
    const report = JSON.parse(await readFile(reportFile));
    report.resources = { jobs, memoryBytes: memory.bytes };
    report.execution = { script, sha256: scriptDigest, frozenScript };
    await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n");
    return report;
  } finally {
    await new Promise((resolve) => (log ? log.end(resolve) : resolve()));
    await memory?.release();
    await release();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    signal?.removeEventListener("abort", cancel);
  }
}
