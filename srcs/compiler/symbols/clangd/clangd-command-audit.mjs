#!/usr/bin/env node
/** Parallel audit of the exact clangd commands emitted for frozen headers. */
import path from "node:path";
import os from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cpuWorkers, mapPool } from "../../../scripts/config/hardware.mjs";

const AUDIT_WORKER_BYTES = 1024 ** 3;

export function clangdAuditLanes(items = Infinity) {
  return cpuWorkers({ perWorkerBytes: AUDIT_WORKER_BYTES, items });
}

/** Remove only the synthetic forced-include pairs emitted by the static
 * header projection. The production compiler flags and the main file remain
 * unchanged, so this is a useful A/B check for polluted header contexts. */
export function stripSyntheticIncludes(command) {
  return command.replace(/\s+-include\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gu, "");
}

function check(command, database, file, timeoutMs, resourceDirectory, checkLocations) {
  return new Promise((resolve, reject) => {
    const args = [`--check=${file}`, `--compile-commands-dir=${database}`, "--log=error"];
    if (!checkLocations) args.push("--check-locations=false");
    if (resourceDirectory) args.push(`--resource-dir=${resourceDirectory}`);
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.once("error", reject);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ...parseClangdCheckOutput(output) });
    });
  });
}

/** `clangd --check` also exercises source-code tweaks. Header main files have
 * no suitable implementation file, so DefineOutline logs an `E` and clangd
 * exits 3 even though the preamble and AST are clean. Those editor-action
 * failures must not force us back to a polluted owner context. Compile
 * diagnostics retain their `[diagnostic-code]` form; every other non-tweak
 * error remains fatal. */
export function parseClangdCheckOutput(output) {
  const diagnostics = [...output.matchAll(/^E\[[^\]]+\] \[([^\]]+)\] (.*)$/gmu)].map((match) => ({
    code: match[1],
    message: match[2],
  }));
  const benignEditorCheck = (line) =>
    /^E\[[^\]]+\]\s+tweak:\s+\S+\s+==>\s+FAIL:/u.test(line) ||
    /^E\[[^\]]+\] Failed to resolve URI : Scheme must be provided in URI:\s*$/u.test(line) ||
    /^E\[[^\]]+\] Failed to convert location: Could not resolve path for file '': Scheme must be provided in URI:\s*$/u.test(
      line,
    ) ||
    /^E\[[^\]]+\] Couldn't infer style \S+\s*$/u.test(line);
  const processErrors = [
    ...new Set(
      output
        .split(/\r?\n/u)
        .filter(
          (line) =>
            /^E\[[^\]]+\]/u.test(line) && !benignEditorCheck(line) && !/^E\[[^\]]+\] \[[^\]]+\] /u.test(line),
        )
        .map((line) => line.replace(/^E\[[^\]]+\]\s*/u, "")),
    ),
  ];
  return { diagnostics, processErrors };
}

export async function auditClangdCommands({
  workspace,
  database,
  trial,
  files,
  command,
  resourceDirectory,
  checkLocations = true,
  timeoutMs = 180_000,
  stripContext = false,
  onProgress = () => {},
}) {
  const entries = trial ?? JSON.parse(await readFile(path.join(database, "compile_commands.json"), "utf8"));
  let auditDatabase = database;
  let temporaryDatabase = null;
  try {
    if (stripContext || trial) {
      temporaryDatabase = await mkdtemp(path.join(os.tmpdir(), "airi-clangd-audit-"));
      await writeFile(
        path.join(temporaryDatabase, "compile_commands.json"),
        `${JSON.stringify(
          stripContext
            ? entries.map((entry) => ({
                ...entry,
                ...(typeof entry.command === "string"
                  ? { command: stripSyntheticIncludes(entry.command) }
                  : {}),
                ...(Array.isArray(entry.arguments)
                  ? {
                      arguments: entry.arguments.filter(
                        (argument, at, all) => argument !== "-include" && all[at - 1] !== "-include",
                      ),
                    }
                  : {}),
              }))
            : entries,
          null,
          2,
        )}\n`,
      );
      auditDatabase = temporaryDatabase;
    }
    const commands = new Set(entries.map((entry) => path.resolve(entry.file)));
    let completed = 0;
    const results = await mapPool(files, clangdAuditLanes(files.length), async (name) => {
      const file = path.resolve(workspace, name);
      const result = commands.has(file)
        ? await check(command, auditDatabase, file, timeoutMs, resourceDirectory, checkLocations)
        : { code: null, signal: null, diagnostics: [], processErrors: [], missing: true };
      onProgress({ completed: ++completed, total: files.length, name, result });
      return { name, ...result };
    });
    const failed = results.filter(
      (result) =>
        !result.missing && (result.signal || result.diagnostics.length || result.processErrors.length),
    );
    return {
      lanes: clangdAuditLanes(files.length),
      strippedContext: stripContext,
      clean: results.filter(
        (result) =>
          !result.missing && !result.signal && !result.diagnostics.length && !result.processErrors.length,
      ).length,
      missing: results.filter((result) => result.missing).map((result) => result.name),
      failures: failed.map(({ name, code, signal, diagnostics, processErrors }) => ({
        name,
        diagnostics: diagnostics.length
          ? diagnostics
          : processErrors.length
            ? processErrors.map((message) => ({ code: "clangd_process_error", message }))
            : [{ code: "clangd_process_exit", message: `clangd exited with ${signal ?? code}` }],
      })),
    };
  } finally {
    if (temporaryDatabase) await rm(temporaryDatabase, { recursive: true, force: true });
  }
}

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const workspace = option("--workspace");
  const database = option("--database");
  const list = option("--files");
  const command = option("--clangd") ?? "clangd";
  const stripContext = process.argv.includes("--strip-context");
  if (!workspace || !database || !list)
    throw Error("usage: clangd-command-audit --workspace DIR --database DIR --files LIST [--clangd FILE]");
  const files = (await readFile(list, "utf8")).split(/\r?\n/u).filter(Boolean);
  const report = await auditClangdCommands({
    workspace,
    database,
    files,
    command,
    stripContext,
    onProgress: ({ completed, total }) => {
      if (completed === total || completed % 16 === 0)
        process.stderr.write(`[clangd:audit] ${completed}/${total}\n`);
    },
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.missing.length || report.failures.length) process.exitCode = 1;
}
