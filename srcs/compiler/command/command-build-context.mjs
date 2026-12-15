/** A resident witness for one committed frozen generation. Invalid witnesses
 * fall back to the ordinary compiler; they never authorize partial output. */
import path from "node:path";
import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { BuildHost } from "./host/build-host.mjs";
import { processHeapMb } from "../../scripts/config/hardware.mjs";
import { digest, keyOf } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import {
  stamp,
  commandExternalInputs,
  commandExternalInputsValid,
} from "./inputs/command-external-inputs.mjs";
import {
  inputWitnessMatches,
  observeInputWitness,
  consumeInputObservation,
} from "./inputs/command-input-observation.mjs";
export { inputWitnessMatches } from "./inputs/command-input-observation.mjs";
import { InputWitnessPool } from "./inputs/command-input-witness-pool.mjs";
import { OUTPUT_SNAPSHOT } from "../output/output-snapshot.mjs";
import { deferMaintenance } from "../authoring/maintenance-task.mjs";
import { indexPreparationReusable } from "../index/index-environment.mjs";
import { readReceipt } from "../output/transaction.mjs";
import { readPublishedCommand } from "../output/derived-command-publication.mjs";
import { DependencyGraph } from "../storage/dependencies/dependency-graph.mjs";

// Stat observations may be refreshed without changing output ownership or
// compiler planning. Keep the complete raw-header authority, excluding only
// the existing observation representation; a generation alone is insufficient.
const stateHeaderAuthority = (header) => {
  const { stats: _stats, statsParts: _statsParts, statsLayout: _statsLayout, ...authority } = header;
  return keyOf("command-state-authority/1", authority);
};
const directoryIdentity = (file) => {
  try {
    const s = lstatSync(file, { bigint: true });
    return s.isDirectory() ? `${s.dev}:${s.ino}` : null;
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes(e.code)) return null;
    throw e;
  }
};
export const commandRequestKey = (options, env) =>
  keyOf(
    "frozen-command-request/1",
    Object.fromEntries(
      Object.entries(options).filter(
        ([k]) => !["profile", "verbose", "force", "verify", "verifyOnly"].includes(k),
      ),
    ),
    Object.entries(env)
      .filter(
        ([k]) =>
          (k.startsWith("AIRI_COMPILER_") &&
            !/REPORT|TIMELINE|RESOURCES|DIAGNOSTIC|PERSISTENT|SERVICE|DAEMON|LOCK_PATH/u.test(k)) ||
          ["NODE_OPTIONS", "NODE_ENV", "LANG", "LC_ALL", "TZ", "AIRI_DOC_CACHE_SCOPE"].includes(k),
      )
      .sort(),
  );

export class CommandBuildContext {
  constructor({ onLog = (chunk, stream) => process[stream].write(chunk) } = {}) {
    this.onLog = onLog;
    this.host = null;
    this.proof = null;
  }
  async observeInputs(root, { options = {} } = {}) {
    if (
      options.force ||
      options.verify === "full" ||
      options.verifyOnly ||
      !this.proof ||
      this.proof.capture.manifest.origin !== path.resolve(root)
    )
      return null;
    const started = performance.now(),
      capture = this.proof.capture;
    let token;
    try {
      token = await observeInputWitness(capture, {
        pool: this.inputPool,
        createPool: () => {
          if (capture.manifest.files.length < 1000) return null;
          return (this.inputPool ??= new InputWitnessPool(capture));
        },
      });
    } catch {
      await this.inputPool?.close();
      this.inputPool = null;
      token = await observeInputWitness(capture);
    }
    this.lastInputObservation = {
      valid: Boolean(token),
      files: capture.manifest.files.length,
      directories: Object.keys(capture.manifest.directoryStamps ?? {}).length,
      ms: performance.now() - started,
    };
    return token;
  }
  async #inputsValid(capture) {
    if (!this.inputPool || this.inputPool.capture !== capture) return inputWitnessMatches(capture);
    try {
      const observed = await observeInputWitness(capture, { pool: this.inputPool });
      return observed ? consumeInputObservation(observed, capture) : false;
    } catch {
      await this.inputPool.close();
      this.inputPool = null;
      return inputWitnessMatches(capture);
    }
  }
  async adopt({ capture, receipt, options, env, output, stateFile, result }) {
    // The accepted pointer is enough for command reuse. Output/stat parts
    // belong to actual export, repair and compilation consumers.
    const before = stamp(stateFile);
    const state = await readReceipt(stateFile, { ownershipOnly: "inputs" });
    if (!state || state.generation !== receipt.generation) return;
    const header = JSON.parse(await readFile(stateFile, "utf8"));
    if (
      !before ||
      stamp(stateFile) !== before ||
      header.generation !== state.generation ||
      header.transaction !== state.transaction ||
      keyOf(header.commandInputs) !== keyOf(state.commandInputs)
    )
      return;
    const snapshot = result?.[OUTPUT_SNAPSHOT];
    // CAS, receipt parts and exports are compiler-owned immutable generations.
    // Foreign edits are repaired by explicit verification, not millions of
    // per-inode watches or a complete scan on every unchanged command.
    const external = commandExternalInputs(state.inputs, capture.manifest, env);
    const files = [stateFile];
    this.proof = {
      capture,
      receipt,
      request: commandRequestKey(options, env),
      output,
      outputIdentity: directoryIdentity(output),
      stateFile,
      outputCount: result?.outputCount ?? state.outputCount,
      transaction: state.transaction,
      stateAuthority: stateHeaderAuthority(header),
      stateCommandInputs: keyOf(header.commandInputs),
      outputSnapshot: snapshot,
      external,
      stateWitness: new Map(files.map((file) => [file, before])),
    };
    await this.inputPool?.close();
    // Native observations already check the complete author metadata. Allocate
    // fallback workers only when a later observation actually needs them.
    this.inputPool = null;
  }
  async tryReuse({ options, env, output, stateFile, lastSuccess, inputWitness }) {
    const started = performance.now(),
      diagnostics = { resident: Boolean(this.proof), timings: {} };
    this.lastReuseDiagnostics = diagnostics;
    try {
      const capture = await this.#tryReuse(
        { options, env, output, stateFile, lastSuccess, inputWitness },
        diagnostics,
      );
      diagnostics.hit = Boolean(capture);
      return capture;
    } finally {
      diagnostics.timings.total = performance.now() - started;
    }
  }
  async #tryReuse({ options, env, output, stateFile, lastSuccess, inputWitness }, diagnostics) {
    let timedAt = performance.now();
    let validatedCapture = null;
    const timed = (name) => {
      const now = performance.now();
      diagnostics.timings[name] = now - timedAt;
      timedAt = now;
    };
    if (
      options.force ||
      options.retryIndex ||
      options.verify === "full" ||
      options.verifyOnly ||
      !lastSuccess
    )
      return null;
    if (!(await indexPreparationReusable(lastSuccess.indexPreparation))) {
      diagnostics.indexRetryDue = true;
      return null;
    }
    if (!this.proof) {
      if (lastSuccess.requestKey !== commandRequestKey(options, env)) return null;
      let manifest;
      try {
        manifest = JSON.parse(await readFile(lastSuccess.manifest, "utf8"));
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes(error.code) && !(error instanceof SyntaxError)) throw error;
        diagnostics.bootstrapMiss = error instanceof SyntaxError ? "invalid-manifest" : "retired-manifest";
        return null;
      }
      if (
        !manifest ||
        typeof manifest !== "object" ||
        manifest.abi !== "command-input-snapshot/1" ||
        manifest.identity !== lastSuccess.snapshot ||
        !Array.isArray(manifest.files) ||
        !Array.isArray(manifest.missing)
      ) {
        diagnostics.bootstrapMiss = "invalid-manifest-identity";
        return null;
      }
      const capture = {
        root: path.dirname(lastSuccess.manifest),
        manifest,
        manifestPath: lastSuccess.manifest,
        identity: manifest.identity,
      };
      timed("manifest");
      const valid = inputWitnessMatches(capture);
      timed("bootstrapInputs");
      if (!valid) return null;
      validatedCapture = capture;
      await this.adopt({ capture, receipt: lastSuccess, options, env, output, stateFile });
      timed("bootstrapOutputs");
    }
    const p = this.proof;
    // A derived producer can advance the accepted output transaction without
    // changing any captured compiler input. Authenticate its issued controls
    // before rebinding the resident witness; a generation change alone never
    // authorizes reuse. The output producer lock is held by our caller.
    if (
      p &&
      p.receipt.generation !== lastSuccess.generation &&
      p.output === output &&
      p.stateFile === stateFile &&
      p.receipt.snapshot === lastSuccess.snapshot &&
      p.request === commandRequestKey(options, env) &&
      lastSuccess.requestKey === p.receipt.requestKey &&
      Object.values(lastSuccess.derived ?? {}).some((value) => value?.generation === lastSuccess.generation)
    ) {
      try {
        const before = stamp(stateFile);
        const state = JSON.parse(await readFile(stateFile, "utf8"));
        const binding = await readPublishedCommand({ root: p.capture.manifest.origin, output, state });
        if (
          before &&
          stamp(stateFile) === before &&
          binding.receipt.commandReceipt === lastSuccess.commandReceipt &&
          binding.receipt.manifest === p.receipt.manifest &&
          binding.receipt.snapshot === p.receipt.snapshot &&
          binding.receipt.generation === lastSuccess.generation &&
          binding.receipt.requestKey === p.receipt.requestKey
        ) {
          p.receipt = binding.receipt;
          p.transaction = state.transaction;
          p.stateAuthority = stateHeaderAuthority(state);
          p.stateCommandInputs = keyOf(state.commandInputs);
          p.outputCount = state.outputCount;
          // The retained output map predates the derived transaction. An
          // eventual fresh host must establish its own complete output map.
          p.outputSnapshot = null;
          p.stateWitness = new Map([[stateFile, before]]);
          diagnostics.derivedAdoption = "issued-command";
        }
      } catch (error) {
        // Damaged or concurrently retired controls use ordinary compilation
        // and its repair/diagnostics; a failed shortcut is never build authority.
        diagnostics.derivedAdoption = "miss";
        diagnostics.derivedAdoptionError = error.message;
      }
      timed("derivedAdoption");
    }
    if (
      !p ||
      p.output !== output ||
      !p.outputIdentity ||
      directoryIdentity(output) !== p.outputIdentity ||
      p.receipt.generation !== lastSuccess.generation ||
      p.receipt.snapshot !== lastSuccess.snapshot ||
      p.request !== commandRequestKey(options, env)
    )
      return null;
    // Bootstrap already authenticated this exact immutable capture for this
    // command. Live edits during output adoption belong to the next command;
    // do not scan the same input tree a second time on service recovery.
    const reusedObservation = consumeInputObservation(inputWitness, p.capture);
    const validInputs =
      reusedObservation || p.capture === validatedCapture || (await this.#inputsValid(p.capture));
    timed("inputs");
    diagnostics.reusedInputObservation = reusedObservation || p.capture === validatedCapture;
    if (reusedObservation) diagnostics.inputObservation = this.lastInputObservation;
    if (!validInputs) return null;
    for (const [file, known] of p.stateWitness) {
      if (stamp(file) === known) continue;
      // Native warm validation can atomically rewrite only stat observations,
      // including byte-identical headers. Authenticate the issued controls and
      // every other raw-header field before refreshing this inode witness.
      if (file !== stateFile || !p.stateAuthority || !p.stateCommandInputs) {
        diagnostics.stateWitnessMiss = file;
        return null;
      }
      try {
        const before = stamp(file),
          state = JSON.parse(await readFile(file, "utf8"));
        if (
          !before ||
          stamp(file) !== before ||
          state.generation !== p.receipt.generation ||
          typeof state.transaction !== "string" ||
          state.transaction !== p.transaction ||
          !state.commandInputs ||
          keyOf(state.commandInputs) !== p.stateCommandInputs ||
          stateHeaderAuthority(state) !== p.stateAuthority
        ) {
          diagnostics.stateWitnessMiss = file;
          diagnostics.stateObservationAdoption = "authority-mismatch";
          return null;
        }
        const binding = await readPublishedCommand({ root: p.capture.manifest.origin, output, state });
        if (
          stamp(file) !== before ||
          binding.receipt.commandReceipt !== p.receipt.commandReceipt ||
          binding.receipt.commandReceipt !== lastSuccess.commandReceipt ||
          binding.receipt.generation !== p.receipt.generation ||
          binding.receipt.manifest !== p.receipt.manifest ||
          binding.receipt.snapshot !== p.receipt.snapshot ||
          binding.receipt.requestKey !== p.receipt.requestKey ||
          keyOf(binding.receipt) !== keyOf(p.receipt) ||
          keyOf(binding.receipt) !== keyOf(lastSuccess)
        ) {
          diagnostics.stateWitnessMiss = file;
          diagnostics.stateObservationAdoption = "issued-control-mismatch";
          return null;
        }
        p.stateWitness.set(file, before);
        diagnostics.stateObservationAdoption = "issued-command";
      } catch (error) {
        diagnostics.stateWitnessMiss = file;
        diagnostics.stateObservationAdoption = "miss";
        diagnostics.stateObservationAdoptionError = error.message;
        return null;
      }
      timed("stateObservationAdoption");
    }
    if (!commandExternalInputsValid(p.external, diagnostics)) return null;
    timed("stateAndExternal");
    diagnostics.notifications = 0;
    diagnostics.checkedOutputs = 0;
    diagnostics.outputValidation = "managed";
    timed("outputs");
    return { ...p.capture, requestedAt: new Date().toISOString(), acquisitionMs: 0, reusedTree: true };
  }
  async compile({ capture, env, options, current, frozenConfig, signal, publication }) {
    await this.hostRelease;
    let runtime = capture.manifest.files.filter(
      (f) =>
        !f.name.includes(".test.") &&
        ((/^(?:srcs\/(?:compiler|plugins|render|scripts|src)\/|srcs\/ops\/|config\/)/u.test(f.name) &&
          !["config/version.yaml", "config/version.local.json"].includes(f.name)) ||
          /^(?:project.yaml|srcs\/(?:package(?:-lock)?\.json|shiki-config\.mjs|tsconfig\.json))$/u.test(
            f.name,
          ) ||
          f.name.endsWith("/collection.yaml")),
    );
    const entries = [
      "srcs/compiler/build.mjs",
      "srcs/compiler/build-host-process.mjs",
      "srcs/compiler/frozen-package-imports.mjs",
      "srcs/compiler/frozen-package-resolver.mjs",
    ];
    const files = new Map(capture.manifest.files.map((file) => [file.name, file]));
    let moduleInputs = [];
    if (entries.every((name) => files.get(name)?.hash)) {
      const relative = (file) => path.relative(current, file).split(path.sep).join("/");
      const graph = new DependencyGraph(
        {
          hash: async (file) => {
            const record = files.get(relative(file));
            if (record?.hash) return record.hash;
            if (record?.link) return digest(await readFile(path.join(capture.root, relative(file))));
            throw Object.assign(Error("module is outside frozen inventory: " + file), { code: "ENOENT" });
          },
          capture: async (file) => ({ bytes: await readFile(path.join(capture.root, relative(file))) }),
        },
        this.runtimeDependencyState,
        {
          scannerKey: async () =>
            keyOf(
              "frozen-host-modules/1",
              [
                "srcs/compiler/storage/dependencies/dependency-graph.mjs",
                "srcs/platform/module-specifiers.mjs",
                "srcs/platform/module-resolution.mjs",
                "srcs/package-lock.json",
              ].map((name) => [name, files.get(name)?.hash ?? null]),
            ),
        },
      );
      const closure = await graph.closure(entries.map((name) => path.join(current, name)));
      signal?.throwIfAborted();
      this.runtimeDependencyState = graph.state;
      // Browser sources are data for client bundling, not Node module state.
      // Keep every actual module, including missing resolution candidates, and
      // retain the broad configuration/implementation boundary elsewhere.
      runtime = runtime.filter(
        (file) =>
          !/^srcs\/src\/(?:client|styles)\//u.test(file.name) || closure.has(path.join(current, file.name)),
      );
      moduleInputs = [...closure].map(([file, value]) => [relative(file), value?.hash ?? null]);
    }
    // Module URLs live under the output's runtime alias; another output's alias
    // is a different import root, so it gets a fresh host.
    const epoch = keyOf(
      "frozen-runtime/1",
      runtime.map((f) => [f.name, f.hash ?? f.link]),
      moduleInputs,
      process.version,
      current,
    );
    if (!this.host)
      this.host = new BuildHost({
        entry: pathToFileURL(path.join(current, "srcs/compiler/build.mjs")),
        hostFile: pathToFileURL(path.join(current, "srcs/compiler/build-host-process.mjs")),
        // This is an allocation ceiling, not a reservation. Actual concurrent
        // working sets still share compiler admission; V8 may use the available
        // execution envelope instead of an unrelated fixed 16 GiB ceiling.
        execArgv: [
          `--max-old-space-size=${processHeapMb()}`,
          "--preserve-symlinks",
          "--preserve-symlinks-main",
          "--import",
          path.join(current, "srcs/compiler/frozen-package-imports.mjs"),
        ],
        env,
        onLog: this.onLog,
        initialOutputs: this.proof?.outputSnapshot
          ? { receipt: this.proof.transaction, snapshot: this.proof.outputSnapshot }
          : undefined,
      });
    let result;
    try {
      this.hostRun = this.host.run(
        {
          ...options,
          signal,
          acceptedInputDelta: capture.manifest.inputDelta,
          frozenCommand: {
            env: Object.fromEntries(
              Object.entries(env).filter(
                ([k]) =>
                  k.startsWith("AIRI_COMMAND_") ||
                  [
                    "AIRI_COMPILER_OUTPUT_ROOT",
                    "AIRI_COMPILER_LOCK_PATH",
                    "AIRI_COMPILER_REPORT",
                    "AIRI_PUBLICATION_REQUEST",
                    "AIRI_LOCAL_PUBLICATION_SIMULATION",
                    "AIRI_LOCAL_PUBLICATION_FAIL_KEY",
                  ].includes(k),
              ),
            ),
            release: {
              version: frozenConfig.site.portal.version,
              release: frozenConfig.site.portal.release,
              identity: frozenConfig.site.portal.identity,
              identities: frozenConfig.site.portal.identities,
            },
          },
        },
        { epoch, env, publication },
      );
      result = await this.hostRun;
    } catch (error) {
      const failed = this.host;
      this.host = null;
      await failed.close();
      throw error;
    } finally {
      this.hostRun = null;
    }
    // The coordinator owns host lifetime; admitted retained data has its own
    // bounded budget. Coordinator close/idle drain releases the entire host.
    await this.writeReport(env.AIRI_COMPILER_REPORT, result);
    return { code: 0, signal: null, buildResult: result };
  }
  async writeReport(file, result) {
    if (file)
      await atomicWrite(
        file,
        JSON.stringify({
          generation: result.generation,
          executionProcesses: { coordinator: process.pid, host: this.host?.pid ?? null },
          committed: result.committed,
          gates: result.gates,
          counters: result.counters,
          timings: result.timings,
          collections: result.collections,
          documents: result.documents,
          resources: result.resources,
          indexSpans: result.indexSpans,
          invalidation: result.invalidation,
          publicationTransfer: result.publicationTransfer,
          nodeResourceUsage: result.nodeResourceUsage,
          nodeResourceUsageScope: result.nodeResourceUsageScope,
          verification: result.verification,
          outputCount: result.outputCount ?? this.proof?.outputCount,
        }),
      ).catch((error) =>
        deferMaintenance(path.dirname(file), "performance-report", error, { generation: result.generation }),
      );
  }
  /** Coordinator idle admission owns this transition; keep the accepted
   * witness usable while releasing the compiler process and its worker heaps. */
  async releaseIdleHost({ root, output, snapshot }) {
    if (this.hostRun || this.hostRelease || this.closing) return { status: "busy" };
    const proof = this.proof;
    if (
      !proof ||
      proof.capture.manifest.origin !== root ||
      proof.output !== output ||
      proof.receipt.snapshot !== snapshot
    )
      return { status: "mismatched" };
    if (!this.host) return { status: "absent" };
    const host = this.host,
      hostPid = host.pid;
    this.host = null;
    const transition = host.close();
    this.hostRelease = transition;
    try {
      await transition;
      return { status: "released", hostPid, snapshot };
    } finally {
      if (this.hostRelease === transition) this.hostRelease = null;
    }
  }
  async releaseIdleResources() {
    if (this.hostRun || this.hostRelease || this.closing) return;
    if (this.proof)
      await this.releaseIdleHost({
        root: this.proof.capture.manifest.origin,
        output: this.proof.output,
        snapshot: this.proof.receipt.snapshot,
      });
    await this.inputPool?.close();
    this.inputPool = null;
  }
  async close() {
    return (this.closing ??= (async () => {
      await this.hostRelease;
      await this.inputPool?.close();
      await this.host?.close();
    })());
  }
}
