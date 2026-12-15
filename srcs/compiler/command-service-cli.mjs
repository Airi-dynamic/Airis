/** Private automatic coordinator for frozen builds. */
import { ensureProgress, emitProgress, withProgressSink, task, taskLog } from "../platform/task-progress.mjs";
await ensureProgress(import.meta.url, "构建");
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { open, lstat, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  serviceLocation,
  requestService,
  serviceUnavailable,
  prepareServiceDirectory,
} from "./command/service-runtime.mjs";
import { runCompilerCli } from "./execution/diagnostics.mjs";
import { serializeTransportError } from "./execution/workers/transport-error.mjs";
import { parseBuildOptions, requireBuildScope } from "./execution/build-options.mjs";
import { prepareCommandVersion, prepareCommandEnvironment } from "./command/command-build-version.mjs";
import { commandCoordinatorVersion } from "./command/command-coordinator-version.mjs";
import { CommandRequestAdmission } from "./command/command-request-admission.mjs";
import { acquireBuildLock } from "../platform/build-lock.mjs";
const entry = fileURLToPath(import.meta.url),
  root = path.resolve(path.dirname(entry), "../..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Release/content stamps are mutable request inputs, not coordinator code.
// In particular a document edit must not restart the resident witness.
const coordinatorVersion = () => commandCoordinatorVersion(root);
export async function mainCommandService(argv = process.argv.slice(2), { nativePrepare = false } = {}) {
  const [command, ...args] = argv;
  if (!["build", "status", "stop", "_serve"].includes(command))
    throw Error("usage: command-service-cli.mjs build|status|stop");
  if (command === "build") requireBuildScope(parseBuildOptions(args));
  if (
    command === "build" &&
    (process.env.AIRI_COMPILER_DAEMON === "0" || process.env.AIRI_DOCS_PRIVATE_PROJECTION === "1")
  ) {
    const { runCommandBuild } = await import("./command/command-build.mjs");
    return runCommandBuild(args, {
      prepare: args.includes("--verify-only")
        ? undefined
        : async () => {
            prepareCommandEnvironment(root);
            return prepareCommandVersion(root, { authority: parseBuildOptions(args).versionAuthority });
          },
    });
  }
  const location = await serviceLocation(root, { ...process.env, AIRI_COMPILER_COMMAND_SERVICE: "frozen/1" });
  if (command === "_serve") {
    if (process.env.AIRI_COMPILER_SERVICE_LOCKED !== location.identity)
      throw Error("private command service must hold its lock");
    let release;
    try {
      release = await acquireBuildLock(path.join(location.directory, "coordinator.lock"));
    } catch (error) {
      if (error.code === "BUILD_LOCK_HELD") return;
      throw error;
    }
    try {
      return await serve(location);
    } finally {
      await release();
    }
  }
  // Status and stop can meet the previous coordinator while it closes its
  // socket. Only discovery retries this transport loss; a dispatched build
  // remains an error because it may already have committed its output.
  const unavailable = (e) =>
    serviceUnavailable(e) || ["ECONNRESET", "EPIPE", "SERVICE_DISCONNECTED"].includes(e.code);
  const stop = () =>
    requestService(location, { method: "stop" }).catch((e) => {
      if (!unavailable(e)) throw e;
    });
  // Stopping an owned process does not need its source checkout to compile.
  if (command === "stop") {
    await stop();
    return;
  }
  const probe = () =>
    requestService(location, { method: "status" }).catch((e) => {
      if (unavailable(e)) return null;
      throw e;
    });
  let state = await probe();
  if (command === "status") {
    console.log(JSON.stringify(state ?? { running: false }, null, 2));
    return;
  }
  // The resident observer rechecks current imports with its retained hash
  // memo. Legacy servers without this protocol retain client-side discovery.
  const version =
    state?.observationProtocol === "coordinator-observation/1" && typeof state.observedVersion === "string"
      ? state.observedVersion
      : await coordinatorVersion();
  if (state && (state.runtimeVersion !== version || state.stopping)) {
    if (!state.stopping) await stop();
    for (let i = 0; i < 200; i++) {
      state = await probe();
      if (!state) break;
      await delay(50);
    }
    if (state) throw Error("previous command coordinator did not stop");
  }
  if (!state) {
    await prepareServiceDirectory(location);
    const log = await open(location.log, "a", 0o600);
    try {
      let failure,
        exited = true;
      const start = () => {
        exited = false;
        const child = spawn(process.execPath, [entry, "_serve"], {
          env: { ...process.env, AIRI_COMPILER_SERVICE_LOCKED: location.identity },
          detached: true,
          stdio: ["ignore", log.fd, log.fd],
        });
        child.unref();
        child.on("error", (e) => {
          failure = e;
        });
        child.on("exit", () => {
          exited = true;
        });
      };
      // Socket closure can precede owner release during a clean shutdown.
      // Retry lock contention, never retry an already dispatched build.
      for (let i = 0; i < 200; i++) {
        if (failure) throw failure;
        if (exited) start();
        state = await probe();
        if (state?.runtimeVersion === version && !state.stopping) break;
        state = null;
        await delay(50);
      }
      if (!state) throw Error("command coordinator did not start: " + location.log);
    } finally {
      await log.close();
    }
  }
  const controller = new AbortController(),
    abort = () => controller.abort(Error("compiler client interrupted"));
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  process.once("SIGHUP", abort);
  try {
    return await requestService(
      location,
      {
        method: "build",
        argv: args,
        nativePrepare,
        report: process.env.AIRI_COMPILER_REPORT ?? null,
        indexInstallation: process.env.AIRI_DOCS_INDEX_INSTALLATION ?? null,
        minimapWorkers: process.env.AIRI_MINIMAP_WORKERS ?? null,
        publicationRequest: process.env.AIRI_PUBLICATION_REQUEST ?? null,
        localPublication: process.env.AIRI_LOCAL_PUBLICATION_SIMULATION ?? null,
        localPublicationFailKey: process.env.AIRI_LOCAL_PUBLICATION_FAIL_KEY ?? null,
        progressParent: process.env.DOCS_TASK_PARENT ?? null,
      },
      {
        signal: controller.signal,
        onProgress: emitProgress,
        onLog: (chunk) => taskLog(chunk, { newline: false }),
      },
    );
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGHUP", abort);
  }
}
async function serve(location) {
  const { runCommandBuild } = await import("./command/command-build.mjs"),
    { CommandBuildContext } = await import("./command/command-build-context.mjs");
  const version = await coordinatorVersion();
  let tail = Promise.resolve(),
    active,
    stopping = false,
    idle,
    hostIdle,
    closing,
    hostHandoff;
  const stopped = Promise.withResolvers(),
    sockets = new Set(),
    controllers = new Map(),
    queue = new CommandRequestAdmission();
  const send = (socket, value) => {
    if (!socket.destroyed) socket.write(JSON.stringify(value) + "\n");
  };
  const context = new CommandBuildContext({
    onLog: (chunk, stream) => {
      if (active) send(active.socket, { type: "log", chunk, stream });
    },
  });
  const close = () =>
    (closing ??= (async () => {
      stopping = true;
      clearTimeout(idle);
      clearTimeout(hostIdle);
      await tail.catch(() => {});
      await hostHandoff;
      await context.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(location.socket, { force: true });
      stopped.resolve();
    })());
  const armIdle = () => {
    clearTimeout(idle);
    clearTimeout(hostIdle);
    // size releases the compiler turn before publication/cleanup. The job set
    // also covers acquisition, queued work and the rest of each command.
    if (stopping || active || queue.jobs.size || hostHandoff) return;
    // Retain the small accepted-input witness across a reading session, while
    // compiler and observation worker heaps leave after ten idle minutes.
    idle = setTimeout(() => void close().catch(stopped.reject), 24 * 60 * 60 * 1000);
    hostIdle = setTimeout(() => {
      const transition = context.releaseIdleResources();
      hostHandoff = transition;
      void transition
        .catch((error) => taskLog("[compiler:idle] " + error.message))
        .finally(() => {
          if (hostHandoff === transition) hostHandoff = null;
        });
    }, 600000);
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "",
      received = false;
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      controllers.get(socket)?.abort(Error("compiler client disconnected"));
    });
    socket.on("data", (chunk) => {
      if (received) return socket.destroy();
      buffer += chunk;
      if (buffer.length > 65536) return socket.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      received = true;
      void (async () => {
        const request = JSON.parse(buffer.slice(0, end));
        if (request.version !== 1 || request.identity !== location.identity)
          throw Error("command service identity mismatch");
        if (request.method === "status") {
          return {
            pid: process.pid,
            runtimeVersion: version,
            observationProtocol: "coordinator-observation/1",
            observedVersion: await coordinatorVersion(),
            active: Boolean(active),
            stopping,
            hostPid: context.host?.pid ?? null,
          };
        }
        if (request.method === "stop") {
          stopping = true;
          await tail.catch(() => {});
          await context.close();
          setImmediate(() => void close());
          return { stopped: true };
        }
        if (request.method === "release-idle-host") {
          if (
            typeof request.output !== "string" ||
            !path.isAbsolute(request.output) ||
            !/^[a-f0-9]{64}$/u.test(request.snapshot ?? "")
          )
            throw Error("invalid compiler handoff request");
          // A compiler turn can end before the command's publication/cleanup.
          if (stopping || active || queue.jobs.size || hostHandoff) return { status: "busy" };
          clearTimeout(idle);
          clearTimeout(hostIdle);
          const transition = context.releaseIdleHost({
            root: location.root,
            output: request.output,
            snapshot: request.snapshot,
          });
          hostHandoff = transition;
          try {
            return await transition;
          } finally {
            if (hostHandoff === transition) hostHandoff = null;
            armIdle();
          }
        }
        if (
          request.method !== "build" ||
          !Array.isArray(request.argv) ||
          request.argv.some((x) => typeof x !== "string") ||
          stopping
        )
          throw Error("invalid command build request");
        if (request.nativePrepare !== undefined && typeof request.nativePrepare !== "boolean")
          throw Error("invalid native preparation request");
        if (
          request.minimapWorkers !== undefined &&
          request.minimapWorkers !== null &&
          (typeof request.minimapWorkers !== "string" ||
            !/^[1-9][0-9]*$/u.test(request.minimapWorkers) ||
            !Number.isSafeInteger(Number(request.minimapWorkers)))
        )
          throw Error("invalid minimap worker limit");
        if (request.report !== null && typeof request.report !== "string") throw Error("invalid report path");
        if (request.indexInstallation != null && typeof request.indexInstallation !== "string")
          throw Error("invalid index installation path");
        requireBuildScope(parseBuildOptions(request.argv));
        const environment = { ...process.env };
        if (request.report === null) delete environment.AIRI_COMPILER_REPORT;
        else environment.AIRI_COMPILER_REPORT = request.report;
        if (request.indexInstallation === null) delete environment.AIRI_DOCS_INDEX_INSTALLATION;
        else if (request.indexInstallation !== undefined)
          environment.AIRI_DOCS_INDEX_INSTALLATION = request.indexInstallation;
        if (typeof request.minimapWorkers === "string")
          environment.AIRI_MINIMAP_WORKERS = request.minimapWorkers;
        for (const [name, value] of [
          ["AIRI_PUBLICATION_REQUEST", request.publicationRequest],
          ["AIRI_LOCAL_PUBLICATION_SIMULATION", request.localPublication],
          ["AIRI_LOCAL_PUBLICATION_FAIL_KEY", request.localPublicationFailKey],
        ]) {
          if (value == null) delete environment[name];
          else if (typeof value === "string") environment[name] = value;
          else throw Error("invalid local publication option");
        }
        clearTimeout(idle);
        clearTimeout(hostIdle);
        const observer = (event) => send(socket, { type: "progress", event });
        const queuedTask = withProgressSink(observer, request.progressParent, () =>
          task("等待输入捕获准入", { kind: "wait", action: "等待输入捕获准入" }),
        );
        queuedTask.update({ state: "waiting", waitingReason: "等待前一请求完成输入捕获" });
        const controller = new AbortController();
        controllers.set(socket, controller);
        const reuseWitness = queue.size === 0;
        const job = queue.enqueue(async (admission) => {
          let compilationStarted = false,
            compileWaitingTask;
          try {
            await hostHandoff;
            queuedTask.end();
            if (socket.destroyed) throw Error("queued compiler request cancelled");
            // Begin acquisition now, not inside the compiler queue. Each command
            // retains a private frozen root and its own report environment.
            return await withProgressSink(observer, request.progressParent, () =>
              runCommandBuild(request.argv, {
                origin: root,
                context,
                signal: controller.signal,
                environment,
                reuseWitness,
                nativePrepare: request.nativePrepare === true,
                onCaptured: () => {
                  compileWaitingTask = withProgressSink(observer, request.progressParent, () =>
                    task("等待编译协调器准入", { kind: "wait", action: "等待编译协调器准入" }),
                  );
                  compileWaitingTask.update({
                    state: "waiting",
                    waitingReason: "冻结输入已捕获，等待前一编译结束",
                  });
                  admission.onCaptured();
                },
                waitForCompile: admission.waitForCompile,
                onCompile: () => {
                  active = { socket, controller };
                  compilationStarted = true;
                  compileWaitingTask?.end();
                },
                onCompiled: () => {
                  if (active?.socket === socket) active = null;
                  admission.onCompiled();
                },
                prepare: request.argv.includes("--verify-only")
                  ? undefined
                  : async () => {
                      prepareCommandEnvironment(root);
                      const options = parseBuildOptions(request.argv);
                      const version = await prepareCommandVersion(root, {
                        authority: options.versionAuthority,
                      });
                      if (reuseWitness && !version.changed)
                        version.inputWitness = await context.observeInputs(root, { options });
                      return version;
                    },
              }),
            );
          } finally {
            controllers.delete(socket);
            if (active?.socket === socket) active = null;
            if (!compilationStarted) {
              queuedTask.end(controller.signal.aborted ? "cancelled" : "failed");
              compileWaitingTask?.end(controller.signal.aborted ? "cancelled" : "failed");
            }
          }
        });
        tail = queue.settled;
        // Admission releases failed/cancelled acquisition only once the job
        // settles. Re-arm after that cleanup, not inside run's finally.
        return job.finally(armIdle);
      })().then(
        (value) => send(socket, { type: "result", value }),
        (e) => {
          const error = serializeTransportError(e);
          send(socket, { type: "error", message: error.message, code: error.code, error });
        },
      );
    });
  });
  const prior = await lstat(location.socket).catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
  if (prior) {
    if (!prior.isSocket()) throw Error("service path is not a socket");
    await rm(location.socket);
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(location.socket, resolve);
  });
  armIdle();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(signal, () => {
      active?.controller.abort(Error(signal));
      for (const socket of sockets) socket.destroy();
      void close();
    });
  return stopped.promise;
}
if (process.argv[1] === entry) await runCompilerCli(() => mainCommandService());
