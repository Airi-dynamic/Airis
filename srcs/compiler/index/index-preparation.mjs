/** Ordinary builds reconstruct configured indexes when local data is missing.
 * Explicit locked/candidate modes retain their distinct root selection rules.
 * All reads refer to frozen source recipes. Never modify the symbol lock. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { keyOf } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { projectRequestKey } from "../symbols/symbols-contract.mjs";
import {
  GATE_POLICY,
  INDEX_FAILURE_COOLDOWN_MS,
  fatalPreparationFailure,
  transientIndexFailure,
} from "../authoring/comments/gate-policy.mjs";
import { requirePromotedRoot } from "../symbols/symbols-root-contract.mjs";
import { observeIndexEnvironment } from "./index-environment.mjs";
import { serializeError, inDiagnosticContext } from "../execution/diagnostics.mjs";

export async function prepareIndex({
  root,
  cache,
  id,
  project,
  required = [],
  citations = [],
  retry = false,
  evidenceFull = true,
  admission = "configured",
  candidatePreview = false,
  load,
  collect,
  fallback,
  implementation,
  observe = observeIndexEnvironment,
  now = Date.now,
}) {
  if (!["development", "locked", "configured"].includes(admission))
    throw Error("invalid semantic admission mode");
  if (admission === "configured")
    return (await import("../symbols/configured-index.mjs")).prepareConfiguredIndex({
      root,
      cache,
      id,
      project,
      required,
      citations,
      retry,
      evidenceFull,
    });
  if (candidatePreview) {
    if (admission !== "development" || retry)
      throw Error("candidate preview requires explicit development without collection");
    const index = requirePromotedRoot(id, project);
    load ??= async (ref) =>
      (await import("../symbols/reader/symbols-consumer.mjs")).loadPrebuiltProject(
        cache,
        id,
        { ...project, index: ref },
        { development: true, full: false, evidenceFull: true },
      );
    const value = await inDiagnosticContext(
      { project: id, request: projectRequestKey(id, project), candidateRoot: index },
      () => load(index),
    );
    return {
      ...value,
      gate: {
        policy: "candidate-preview-explicit-root/1",
        project: id,
        request: projectRequestKey(id, project),
        state: "ready",
        candidateRoot: index,
        root: value.ref.hash,
        reused: true,
        accepted: false,
        publication: "development-preview-not-publishable",
      },
    };
  }
  if (admission === "locked") {
    if (retry) throw Error("locked publication cannot recollect indexes; collect and promote separately");
    const index = requirePromotedRoot(id, project);
    // Return BEFORE importing collection code, scanning implementations or
    // reading mutable effective/receipt caches. A corrupt root stays an error.
    load ??= async (root) =>
      (await import("../symbols/reader/symbols-consumer.mjs")).loadPrebuiltProject(
        cache,
        id,
        { ...project, index: root },
        { development: false, full: false, evidenceFull: true },
      );
    const value = await inDiagnosticContext(
      { project: id, request: projectRequestKey(id, project), acceptedRoot: index },
      () => load(index),
    );
    return {
      ...value,
      gate: {
        policy: "locked-semantic-admission/1",
        project: id,
        request: projectRequestKey(id, project),
        state: "ready",
        acceptedRoot: index,
        root: value.ref.hash,
        reused: true,
      },
    };
  }
  let semanticImplementation;
  if (!load) {
    const consumer = await import("../symbols/reader/symbols-consumer.mjs");
    load = (index) =>
      consumer.loadPrebuiltProject(
        cache,
        id,
        { ...project, ...(index ? { index } : {}) },
        { development: true, full: false, evidenceFull: false },
      );
  }
  if (!implementation || !collect || !fallback) {
    const native = await import("../symbols/acceptance/symbols-prebuild.mjs");
    implementation ??= await native.prebuildImplementation(project.configuration);
    semanticImplementation = await native.projectionImplementation(project.configuration);
    collect ??= () =>
      native.prebuildProject({ root, cache, id, project, tolerateFailures: true, refreshAdapters: true });
    fallback ??= async () => {
      const { captureGitSnapshot } = await import("../symbols/symbols-snapshot.mjs");
      const snapshot = await captureGitSnapshot({ root, cache, id, project });
      const sourceFiles = [
        ...new Set([
          ...Object.keys(snapshot.files).filter((name) => snapshot.files[name].role !== "dependency"),
          ...required.filter((name) => snapshot.files[name]),
        ]),
      ].sort();
      const delivery = await native.prebuildSourceWindows({
        cache,
        id,
        snapshot,
        started: performance.now(),
        project: { ...project, configuration: { sourceFiles } },
        requestOverride: projectRequestKey(id, project),
        omitReceipt: true,
        sourceOnlyFallback: true,
      });
      const unavailable = required.filter((name) => !snapshot.files[name]);
      if (unavailable.length) delivery.omissions.unavailableRequiredSources = unavailable;
      return delivery;
    };
  }
  const request = projectRequestKey(id, project);
  const environment = await observe(root, project);
  const identity = keyOf(GATE_POLICY, request, implementation, environment.identity);
  const file = path.join(cache, "effective", identity + ".json");
  let previous;
  try {
    previous = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code && error.code !== "ENOENT") throw error;
  }
  const status = (state, extra = {}) => ({
    policy: GATE_POLICY,
    project: id,
    request,
    identity,
    environment: environment.observations,
    state,
    ...extra,
  });
  const save = async (value, gate) => {
    await atomicWrite(file, JSON.stringify({ version: 1, identity, index: value?.ref?.hash ?? null, gate }));
    return value ? { ...value, gate } : { gate };
  };
  if (environment.sourceError)
    return save(
      null,
      status("degraded", {
        reason: environment.sourceError,
        code: "SOURCE_IDENTITY_UNVERIFIED",
        retryAt: now() + INDEX_FAILURE_COOLDOWN_MS,
      }),
    );
  if (
    previous?.identity === identity &&
    previous.gate?.state === "degraded" &&
    !retry &&
    previous.gate.retryAt > now()
  ) {
    let value;
    if (previous.index)
      try {
        value = await load(previous.index);
      } catch (error) {
        if (fatalPreparationFailure(error)) throw error;
      }
    return { ...value, gate: { ...previous.gate, cooledDown: true } };
  }
  if (previous?.identity === identity && previous.gate?.state === "ready" && previous.index) {
    try {
      return { ...(await load(previous.index)), gate: previous.gate };
    } catch (error) {
      if (fatalPreparationFailure(error)) throw error;
    }
  }
  // A locked root or a candidate receipt still has to pass the same machine
  // proof. A known stale implementation triggers collection, not promotion.
  let receipt;
  try {
    receipt = JSON.parse(await readFile(path.join(cache, "receipts", request + ".json"), "utf8"));
  } catch {}
  const retryingFailure = previous?.identity === identity && previous.gate?.state === "degraded";
  // A previous failed admission must retry its failed units after cooldown or
  // an explicit retry. A stale candidate must not silently erase that failure.
  if (
    !retryingFailure &&
    (!receipt?.implementation ||
      receipt.implementation === implementation ||
      (receipt.scopeImplementation && receipt.scopeImplementation === semanticImplementation))
  ) {
    try {
      const value = await load(receipt?.index ?? project.index);
      return save(value, status("ready", { root: value.ref.hash, reused: true }));
    } catch (error) {
      if (fatalPreparationFailure(error)) throw error;
    }
  }
  let failure;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const receipt = await collect();
      const value = await load(receipt.index);
      if (receipt.failedUnits?.length)
        return save(
          value,
          status("degraded", {
            root: value.ref.hash,
            failedUnits: receipt.failedUnits,
            retryAt: now() + INDEX_FAILURE_COOLDOWN_MS,
          }),
        );
      return save(value, status("ready", { root: value.ref.hash, repaired: true, attempts: attempt + 1 }));
    } catch (error) {
      if (fatalPreparationFailure(error)) throw error;
      failure = error;
      if (!transientIndexFailure(error)) break;
    }
  }
  const gate = status("degraded", {
    reason: failure.message,
    code: failure.code ?? null,
    evidence: serializeError(failure),
    retryAt: now() + INDEX_FAILURE_COOLDOWN_MS,
  });
  console.warn(`[symbols:degraded] ${id}: ${failure.message}`);
  let value;
  try {
    const source = await fallback();
    value = await load(source.index);
    gate.root = value.ref.hash;
    gate.sourceOmissions = source.omissions;
  } catch (error) {
    if (fatalPreparationFailure(error)) throw error;
    gate.sourceFailure = error.message;
  }
  return save(value, gate);
}
