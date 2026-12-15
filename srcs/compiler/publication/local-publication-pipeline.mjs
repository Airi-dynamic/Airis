/** Explicit publication transport of actual compiler output-ready manifests.
 * The existing pool awaits ready(): at most one batch per active worker is
 * pending, and each batch is limited to 64 names. CAS bytes stay on disk. */
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest } from "../storage/store.mjs";
import { pinTransactionCommandInputs } from "../command/inputs/command-output-input-pins.mjs";
import { assertCommittedCommentPolicy } from "../authoring/comments/comment-policy.mjs";
import {
  assertCommittedContextCoverage,
  assertPublicationDestination,
  isPrePublicationTarget,
  validatePublicationTarget,
} from "./inputs/publication-committed-inputs.mjs";
import { assertNoImplicitDocumentPublication } from "../document/document-build-scope.mjs";
import { registerPublicationMaintenance } from "./delivery/publication-maintenance.mjs";
import { publicationPython } from "./delivery/publication-python.mjs";
import { deferMaintenance } from "../authoring/maintenance-task.mjs";
import { compilerResources } from "../../scripts/config/hardware.mjs";
import { readReceipt } from "../output/transaction.mjs";
import { withTask } from "../../platform/task-progress.mjs";

let publicationTransport;
/** Installed by the private host, whose parent owns transport process lifetime. */
export function configurePublicationTransport(transport) {
  publicationTransport = transport;
}

async function proxyPipeline(options, transport) {
  const { id } = await transport("open", { options });
  let handedOff = false;
  return {
    ready: (value) => transport("ready", { id, value }),
    async closed(value) {
      const result = await transport("capture", { id, value });
      handedOff = true;
      return result.report;
    },
    abort: () => (handedOff ? undefined : transport("abort", { id })),
  };
}

/** One command owns its Python processes beyond renderer/compile completion. */
export class PublicationOwner {
  constructor({ signal, workerFile } = {}) {
    this.controller = new AbortController();
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.workerFile = workerFile;
    this.pipelines = new Map();
    this.sequence = 0;
    this.openings = new Set();
    this.closed = false;
  }
  retainInputs(pin) {
    if (this.inputPin || this.closed || !pin?.release) throw Error("invalid publication input lease");
    this.inputPin = pin;
  }
  async request(operation, { id, options, value } = {}) {
    this.signal?.throwIfAborted();
    if (this.closed) throw Error("publication owner is closed");
    if (operation === "open") {
      if (!this.workerFile || !path.isAbsolute(this.workerFile))
        throw Error("publication requires its frozen worker source");
      const opening = createPublicationPipeline({
        ...options,
        // Absence in a captured request is authoritative. A resident owner
        // can inherit simulation settings from the command that started it.
        environment: {},
        workerFile: this.workerFile,
        signal: this.signal,
        transport: null,
      });
      this.openings.add(opening);
      try {
        const pipeline = await opening;
        if (!pipeline) throw Error("publication owner requires an explicit destination");
        if (this.closed) {
          await pipeline.abort();
          throw Error("publication owner closed during initialization");
        }
        id = ++this.sequence;
        this.pipelines.set(id, pipeline);
        return { id };
      } finally {
        this.openings.delete(opening);
      }
    }
    const pipeline = this.pipelines.get(id);
    if (!pipeline) throw Error("unknown owned publication pipeline");
    if (operation === "ready") return pipeline.ready(value);
    if (operation === "capture") return pipeline.capture(value);
    if (operation === "prepare") return pipeline.prepare(value);
    if (operation === "abort") {
      await pipeline.abort();
      this.pipelines.delete(id);
      return;
    }
    throw Error("unknown publication transport operation");
  }
  async finish() {
    if (!this.pipelines.size) return;
    let report;
    for (const pipeline of this.pipelines.values())
      report = await withTask(
        {
          action: "传输已提交产物",
          unit: "对象",
          capability: "opaque",
          reason: "形成对象差异后按批次汇报",
        },
        (reporter) => pipeline.finish(reporter),
      );
    return report;
  }
  async abort() {
    this.closed = true;
    this.controller.abort(new DOMException("publication owner closed", "AbortError"));
    await Promise.allSettled([...this.openings]);
    const stopped = await Promise.allSettled(
      [...this.pipelines.values()].map((pipeline) => pipeline.abort()),
    );
    const failures = stopped.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "publication processes did not drain");
    this.pipelines.clear();
    await this.inputPin?.release();
  }
}

export async function createPublicationPipeline({
  root,
  outputRoot,
  artifactRoot,
  stateFile,
  publication,
  commandInputs,
  collections,
  workers,
  signal,
  portal = false,
  all = portal,
  maintenanceDirectory,
  overlapReady = false,
  workerFile = fileURLToPath(new URL("../../ops/local_publication_pipeline.py", import.meta.url)),
  transport = publicationTransport,
  environment = process.env,
  report = environment.AIRI_LOCAL_PUBLICATION_SIMULATION,
  failKey = environment.AIRI_LOCAL_PUBLICATION_FAIL_KEY,
  target = environment.AIRI_PUBLICATION_REQUEST
    ? JSON.parse(environment.AIRI_PUBLICATION_REQUEST)
    : undefined,
} = {}) {
  if (!report && !target) return null;
  target ??= {
    kind: "loopback",
    args: ["--pre", ...(all ? ["--all"] : collections.flatMap((name) => ["--collection", name]))],
  };
  validatePublicationTarget(target);
  assertPublicationDestination(publication, { preview: isPrePublicationTarget(target) });
  if (transport)
    return proxyPipeline(
      {
        root,
        outputRoot,
        artifactRoot,
        stateFile,
        publication,
        commandInputs,
        collections,
        workers,
        portal,
        all,
        maintenanceDirectory,
        overlapReady,
        report,
        failKey,
        target,
      },
      transport,
    );
  workers ??= compilerResources().workers;
  if (report && (!path.isAbsolute(report) || path.resolve(report) !== report))
    throw Error("local publication report requires an absolute path");
  if (
    !commandInputs?.manifest ||
    !commandInputs.snapshot ||
    commandInputs.origin !== root ||
    commandInputs.output !== outputRoot
  )
    throw Error("local publication simulation requires captured command inputs");
  const python =
    target.kind !== "website" && !target.args.includes("--dry-run")
      ? await publicationPython(root, { signal })
      : "python3";
  const generation = digest("local-publication-inflight/1\0" + commandInputs.snapshot + "\0" + outputRoot);
  await pinTransactionCommandInputs({
    root,
    directory: path.dirname(path.dirname(commandInputs.manifest)),
    receipt: { ...commandInputs, generation },
  });
  if (report) await mkdir(path.dirname(report), { recursive: true });
  const child = spawn(python, [workerFile], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", AWS_EC2_METADATA_DISABLED: "true" },
  });
  const pending = [],
    deliveries = new Set();
  const handoffLimit = Math.max(1, Math.min(64, workers));
  let handoffPeak = 0;
  let reporter,
    lastProgress,
    failure,
    closing = false,
    ended = false;
  const fail = (error) => {
    failure ??= error;
    while (pending.length) pending.shift().reject(error);
  };
  child.once("error", fail);
  const exited = new Promise((resolve) =>
    child.once("close", (code, exitSignal) => {
      ended = true;
      if (!closing || pending.length) {
        const reason = exitSignal ?? `退出码 ${code}`;
        const progress = lastProgress
          ? `，最后报告处理了 ${lastProgress.completed}/${lastProgress.total} 个对象`
          : "";
        fail(
          failure ??
            Error(`发布进程提前退出（${reason}）${progress}。未收到完整的发布确认，请按原范围重试。`),
        );
      }
      resolve();
    }),
  );
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      fail(error);
      return;
    }
    if (message.progress) {
      lastProgress = message.progress;
      const { completed, total, uploaded, unchanged, errors } = message.progress;
      reporter?.update({
        completed,
        total,
        failed: errors,
        object: `已上传 ${uploaded} 个，复用 ${unchanged} 个`,
      });
      return;
    }
    const request = pending.shift();
    if (!request) {
      fail(Error("unexpected local publication reply"));
      return;
    }
    if (!message.ok) {
      const error = Error(message.error);
      request.reject(error);
      fail(error);
    } else request.resolve(message);
  });
  function request(value) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      child.stdin.write(JSON.stringify(value) + "\n", (error) => {
        if (error) fail(error);
      });
    });
  }
  child.stdin.on("error", fail);
  const abort = async () => {
    closing = true;
    child.stdin.end();
    if (!ended) child.kill("SIGTERM");
    const kill = setTimeout(() => {
      if (!ended) child.kill("SIGKILL");
    }, 5000);
    kill.unref();
    try {
      await exited;
    } finally {
      clearTimeout(kill);
      signal?.removeEventListener("abort", cancel);
    }
  };
  const cancel = () => {
    fail(signal.reason ?? Error("local publication cancelled"));
    child.kill("SIGTERM");
  };
  signal?.addEventListener("abort", cancel, { once: true });
  let qualityScope, captured, prepared, preparedReceipt;
  try {
    signal?.throwIfAborted();
    qualityScope = await request({
      operation: "init",
      root,
      outputRoot,
      artifactRoot,
      publication,
      collections,
      workers,
      report,
      failKey,
      generation,
      portal,
      target,
      transferProgress: true,
    });
  } catch (error) {
    await abort();
    throw error;
  }
  let stagingError;
  const deliver = async (value) => {
    while (deliveries.size >= handoffLimit) {
      await Promise.race(deliveries);
      if (failure) throw failure;
    }
    if (failure) throw failure;
    if (stagingError) return;
    const delivery = request(value).then((result) => {
      stagingError ??= result.stagingError;
    });
    if (!overlapReady) return delivery;
    deliveries.add(delivery);
    handoffPeak = Math.max(handoffPeak, deliveries.size);
    void delivery.then(
      () => deliveries.delete(delivery),
      (error) => {
        deliveries.delete(delivery);
        fail(error);
      },
    );
  };
  const closingReceipt = async (committedGeneration) => {
    await Promise.all(deliveries);
    if (failure) throw failure;
    const receipt = preparedReceipt ?? (await readReceipt(stateFile, { ownershipOnly: "publication" }));
    if (receipt.generation !== committedGeneration)
      throw Error("local simulation requires the committed output receipt");
    assertNoImplicitDocumentPublication(receipt);
    assertCommittedContextCoverage(receipt, {
      preview: isPrePublicationTarget(target),
    });
    if (target && !target.args.includes("--pre"))
      assertCommittedCommentPolicy(receipt, {
        collections: qualityScope.collections,
        portal: qualityScope.portal,
      });
    preparedReceipt = receipt;
    return receipt;
  };
  return {
    async ready({ outputs, collection, pageCurrent }) {
      signal?.throwIfAborted();
      if (stagingError) return;
      const control = pageCurrent && outputs[pageCurrent] ? [pageCurrent, outputs[pageCurrent]] : undefined;
      let batch = {},
        count = 0;
      for (const name in outputs) {
        // The worker verifies the authoritative publication resource policy. This
        // cheap filter avoids sending mutable HTML, metadata and hidden controls.
        if (
          !/[a-f0-9]{64}\.[a-z0-9.]+$/u.test(name) ||
          !name
            .split("/")
            .at(-1)
            .startsWith(outputs[name] + ".")
        )
          continue;
        batch[name] = outputs[name];
        count++;
        if (count === 64) {
          await deliver({ operation: "ready", outputs: batch, collection, pageCurrent: control });
          batch = {};
          count = 0;
        }
      }
      if (count) await deliver({ operation: "ready", outputs: batch, collection, pageCurrent: control });
    },
    async capture({ generation: committedGeneration }) {
      if (captured || prepared) throw Error("publication was already handed off");
      const receipt = await closingReceipt(committedGeneration);
      const result = await request({
        operation: "capture",
        generation: committedGeneration,
        publication: receipt.publication,
      });
      stagingError ??= result.stagingError;
      captured = result.captured;
      prepared = result.prepared ? result : undefined;
      return result;
    },
    async prepare({ generation: committedGeneration }) {
      if (prepared) return prepared;
      const receipt = await closingReceipt(committedGeneration);
      const result = await request({
        operation: "prepare",
        generation: committedGeneration,
        publication: receipt.publication,
      });
      prepared = result;
      return result;
    },
    async finish(progressReporter) {
      reporter = progressReporter;
      if (stagingError) throw Error(stagingError);
      if (!prepared && captured) await this.prepare({ generation: captured.generation });
      if (!prepared) throw Error("publication must be prepared before transfer completion");
      try {
        const result = await request({ operation: "finish", id: prepared.prepared.id });
        result.report.handoff = { limit: handoffLimit, peak: handoffPeak };
        closing = true;
        child.stdin.end();
        await exited;
        if (result.report.committed && result.report.pendingRetirement) {
          try {
            result.report.maintenance = await registerPublicationMaintenance(
              {
                root,
                outputRoot,
                publication: preparedReceipt.publication,
                target,
                report,
                pendingRetirement: result.report.pendingRetirement,
              },
              { directory: maintenanceDirectory },
            );
          } catch (error) {
            await deferMaintenance(path.dirname(stateFile), "publication-retirement-admission", error, {
              outputRoot,
            });
          }
        }
        return result.report;
      } finally {
        await abort();
      }
    },
    async closed(value) {
      await this.prepare(value);
      return this.finish();
    },
    abort,
  };
}

/** The command witness already owns the output lease. Publication must still
 * visit its destination after a compiler no-op, without invalidating that hit. */
export async function publishCommittedOutput({
  root,
  outputRoot,
  stateFile,
  environment = process.env,
  signal,
  workers,
  transport,
} = {}) {
  if (!environment.AIRI_PUBLICATION_REQUEST && !environment.AIRI_LOCAL_PUBLICATION_SIMULATION) return;
  const receipt = await readReceipt(stateFile, { ownershipOnly: "publication" });
  const target = environment.AIRI_PUBLICATION_REQUEST
    ? JSON.parse(environment.AIRI_PUBLICATION_REQUEST)
    : undefined;
  if (environment.AIRI_PUBLICATION_REQUEST) validatePublicationTarget(target);
  if (receipt)
    assertCommittedContextCoverage(receipt, {
      preview: target
        ? isPrePublicationTarget(target)
        : Boolean(environment.AIRI_LOCAL_PUBLICATION_SIMULATION),
    });
  const pipeline = await createPublicationPipeline({
    root,
    outputRoot,
    stateFile,
    artifactRoot: receipt.artifactRoot ?? path.dirname(stateFile),
    publication: receipt.publication,
    commandInputs: receipt.commandInputs,
    collections: Object.keys(receipt.collections ?? {}),
    portal: true,
    environment,
    target,
    signal,
    workers,
    transport,
  });
  try {
    return await pipeline.closed({ generation: receipt.generation });
  } finally {
    await pipeline.abort();
  }
}
