/** Executable stage selection, not a substitute for cache or release admission.
 * Deferred adapter work is explicit: an outer miss never means all RPCs need
 * replay, and a declaration digest is never presented as a native context ID. */
import { keyOf } from "../storage/content-identity.mjs";
import { expandProviderContexts } from "../symbols/providers/symbols-provider-contexts.mjs";
import { captureGenerationChangeSet } from "../output/generation-change-set.mjs";
import { hash, projectRequestKey } from "../symbols/symbols-contract.mjs";

// The frozen child could not complete the index from retained proofs.
export const INDEX_REUSE_MISS = 75;

function seal(value) {
  return { ...value, identity: keyOf("IndexChangePlan/1", value) };
}
export function createIndexChangePlan({
  operation,
  id,
  project,
  snapshot,
  implementation,
  reuse,
  collection = null,
  dispatch = false,
  frozenInput = null,
  changeSet,
}) {
  if (!["plan", "update"].includes(operation)) throw Error("invalid index change operation");
  hash(snapshot.digest);
  hash(implementation);
  if (frozenInput !== null) hash(frozenInput);
  const request = projectRequestKey(id, project),
    complete = reuse?.hit === true;
  if (
    collection &&
    (collection.schema !== "SourceCollectionPlan/1" || !["reuse", "compute"].includes(collection.decision))
  )
    throw Error("invalid prepared collection plan");
  if (collection) {
    hash(collection.identity);
    hash(collection.verifier);
    if (collection.proof !== null) hash(collection.proof);
  }
  const retained = !complete && collection?.decision === "reuse";
  const coreRetained = collection?.semanticCore?.decision === "reuse";
  if (collection?.semanticCore) {
    const core = collection.semanticCore;
    if (core.schema !== "SourceCollectionPlan/1" || !["reuse", "compute"].includes(core.decision))
      throw Error("invalid semantic core plan");
    hash(core.identity);
    hash(core.verifier);
    if (core.proof !== null) hash(core.proof);
  }
  const execution = {
    action: complete
      ? "reuse-index"
      : retained
        ? "assemble-collection"
        : coreRetained
          ? "compose-source-delivery"
          : collection
            ? "collect-context"
            : dispatch
              ? "dispatch-contexts"
              : "resolve-collection",
    collection: collection ? structuredClone(collection) : null,
  };
  if (
    complete &&
    (reuse.receipt?.project !== id ||
      reuse.receipt.request !== request ||
      reuse.receipt.snapshot !== snapshot.digest ||
      reuse.receipt.implementation !== implementation ||
      !reuse.receipt.closureProof?.proof)
  )
    throw Error("inconsistent verified index reuse");
  const contexts = expandProviderContexts(project.configuration).map((row) => ({
    selector: row.key + ":" + row.index + (row.variant ? ":" + row.variant : ""),
    backend: row.provider.backend,
    variant: row.variant,
    platform: row.platform,
    module: row.provider.module ?? null,
    declaration: keyOf(row.provider),
    nativeIdentity: null,
    dependencyGranularity: "context-unless-adapter-provides-verified-dependencies",
  }));
  if (project.configuration.clangd)
    contexts.unshift({
      selector: "clangd",
      backend: "clangd",
      variant: null,
      platform: null,
      module: null,
      declaration: keyOf(project.configuration.clangd),
      nativeIdentity: null,
      dependencyGranularity: "context-unless-adapter-provides-verified-dependencies",
    });
  const nodes = [
    {
      id: "source-binding",
      kind: "source-binding",
      decision: "prepared",
      dependsOn: [],
      output: snapshot.digest,
      reason: snapshot.reused ? "verified-frozen-source-snapshot-reused" : "frozen-source-snapshot-prepared",
    },
  ];
  for (const context of contexts) {
    const base = context.selector;
    nodes.push({
      id: "context/" + base,
      kind: "compilation-context",
      context: base,
      dependsOn: ["source-binding"],
      decision: complete || retained || coreRetained ? "reuse" : "inspect",
      reason: complete
        ? "verified-complete-index"
        : retained
          ? "completed-collection-checkpoint"
          : coreRetained
            ? "completed-semantic-core"
            : "adapter-must-resolve-native-inputs-and-session-policy",
    });
    nodes.push({
      id: "raw/" + base,
      kind: "raw-query",
      context: base,
      dependsOn: ["context/" + base],
      decision: complete || retained || coreRetained ? "reuse" : "inspect",
      reason: complete
        ? "verified-complete-index"
        : retained
          ? "completed-collection-checkpoint"
          : coreRetained
            ? "completed-semantic-core"
            : "resolve-exact-raw-query-checkpoints-before-starting-service",
    });
    nodes.push({
      id: "reader/" + base,
      kind: "reader-entry",
      context: base,
      dependsOn: ["raw/" + base],
      decision: complete || retained || coreRetained ? "reuse" : "inspect",
      reason: complete
        ? "verified-complete-index"
        : retained
          ? "completed-collection-checkpoint"
          : coreRetained
            ? "completed-semantic-core"
            : "resolve-completed-reader-entries-with-native-context-evidence",
    });
  }
  nodes.push({
    id: "normalized",
    kind: "normalized-partitions",
    dependsOn: contexts.length ? contexts.map((row) => "reader/" + row.selector) : ["source-binding"],
    decision: complete || retained ? "reuse" : "inspect",
    reason: complete
      ? "verified-complete-index"
      : retained
        ? "completed-collection-checkpoint"
        : "reuse-normalized-inputs-and-unchanged-partitions-where-proven",
  });
  nodes.push({
    id: "presentation",
    kind: "presentation-partitions",
    dependsOn: ["normalized"],
    decision: complete ? "reuse" : "inspect",
    reason: complete ? "verified-complete-index" : "output-equality-stops-downstream-propagation",
  });
  nodes.push({
    id: "verification",
    kind: "verification-proofs",
    dependsOn: ["presentation"],
    decision: complete ? "verified" : "inspect",
    reason: complete
      ? "owned-closure-and-retained-audit-proofs-checked"
      : "new-output-must-pass-unchanged-correctness-gates",
  });
  return seal({
    schema: "IndexChangePlan/1",
    operation,
    phase: "prepared",
    project: id,
    request,
    frozenInput,
    sourceSnapshot: snapshot.digest,
    implementation,
    baseline: {
      lockedRoot: project.index ?? null,
      verifiedCachedRoot: complete ? reuse.receipt.index : null,
    },
    requestScope: {
      configuration: keyOf(project.configuration),
      sourceFileCount: Array.isArray(project.configuration.sourceFiles)
        ? project.configuration.sourceFiles.length
        : null,
    },
    execution,
    cache: {
      completeIndex: complete ? "verified-reuse" : "not-reused",
      reason: complete ? "verified-complete-index" : (reuse?.reason ?? "not-inspected"),
      ...(reuse?.detail ? { detail: reuse.detail } : {}),
    },
    contexts,
    nodes,
    ...(changeSet ? { changeSet: captureGenerationChangeSet(changeSet) } : {}),
    publicationAccepted: false,
    boundary:
      "Prepared plan only. Unresolved adapter nodes are not cache hits or RPC counts. Declaration hashes are not native semantic identities; release acceptance remains separate.",
  });
}
/** Select exactly one stage continuation. The collector's lease-bound prepared
 * capability separately enforces reuse/compute; a serialized plan alone is
 * never authority to reuse raw answers. */
export async function executeIndexChangePlan(plan, actions) {
  const { identity, ...body } = plan;
  if (
    identity !== keyOf("IndexChangePlan/1", body) ||
    plan.phase !== "prepared" ||
    plan.operation !== "update"
  )
    throw Error("invalid executable index change plan");
  const action = plan.execution?.action;
  if (
    ![
      "reuse-index",
      "assemble-collection",
      "compose-source-delivery",
      "collect-context",
      "dispatch-contexts",
    ].includes(action) ||
    typeof actions[action] !== "function"
  )
    throw Error("unresolved index execution action");
  return actions[action]();
}
export function finishIndexChangePlan(plan, receipt) {
  const { identity, ...body } = plan;
  if (identity !== keyOf("IndexChangePlan/1", body) || plan.phase !== "prepared")
    throw Error("invalid prepared index change plan");
  if (
    receipt.project !== plan.project ||
    receipt.request !== plan.request ||
    receipt.snapshot !== plan.sourceSnapshot ||
    receipt.implementation !== plan.implementation ||
    receipt.failedUnits?.length
  )
    throw Error("index update result does not complete this plan");
  hash(receipt.index);
  return seal({
    ...body,
    phase: "completed",
    prepared: identity,
    result: {
      index: receipt.index,
      reused: receipt.reused === true,
      rootChangedFromLock:
        plan.baseline.lockedRoot === null ? null : receipt.index !== plan.baseline.lockedRoot,
      downstream:
        receipt.index === plan.baseline.lockedRoot ? "unchanged-root" : "changed-root-requires-acceptance",
      counters: receipt.counters ?? {},
      cache: receipt.cache ?? null,
      ...(receipt.executionMetrics ? { executionMetrics: receipt.executionMetrics } : {}),
    },
    boundary:
      "Completed collection/update, not promotion or publication. Detailed adapter checkpoint/RPC outcomes must be read from their evidence; prepared inspect decisions are not re-labelled as full recollection.",
  });
}
export function failIndexChangePlan(plan, error) {
  const { identity, ...body } = plan;
  if (identity !== keyOf("IndexChangePlan/1", body) || plan.phase !== "prepared")
    throw Error("invalid prepared index change plan");
  return seal({
    ...body,
    phase: "failed",
    prepared: identity,
    error: { code: error.code ?? null, message: String(error.message ?? error) },
    boundary:
      "Failed update. Only independently completed cache nodes survive; this plan is not a success or release receipt.",
  });
}
