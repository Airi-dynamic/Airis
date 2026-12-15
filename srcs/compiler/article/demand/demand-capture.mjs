import { serialize } from "node:v8";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { publishDemandPlan, captureDemandFragment } from "./demand-plan.mjs";
import { demandContributions } from "./demand-contributions.mjs";
const HASH = /^[a-f0-9]{64}$/u;
const invalid = (message) => Object.assign(Error(message), { code: "DEVELOPMENT_DEMAND_INVALID" });

/** Persist a producer recipe, never a successful document receipt. Context,
 * syntax and implementation identities are captured before demand arrives. */
export async function captureRegionDemand({
  store,
  document,
  sourceDigest,
  parts,
  active,
  inherited,
  options,
  semanticContext,
  onCaptured,
  syntaxIndex,
  fragment = false,
}) {
  if (
    !document ||
    !HASH.test(sourceDigest) ||
    !HASH.test(semanticContext) ||
    !HASH.test(options.regionKey ?? "") ||
    !HASH.test(options.analysisKey ?? "")
  )
    throw invalid("demand requires frozen source, context and producer identities");
  const tasks = new Map();
  for (const task of active) {
    const data = {
      version: 1,
      engine: process.versions.v8,
      node: task.node,
      ...(task.force ? { force: true, recoveryBody: task.recoveryBody } : {}),
      semanticContext,
      regionKey: options.regionKey,
      analysisKey: options.analysisKey,
      codeKey: options.codeKey,
      semanticIR: true,
      semanticPage: true,
    };
    const input = await store.put(serialize(data));
    tasks.set(task.originalOrdinal ?? task.ordinal, {
      kind: "pending",
      input,
      sourcePosition: task.node.position ?? null,
    });
  }
  for (const [ordinal, result] of inherited)
    if (!result.semanticPage) {
      const data = {
        version: 1,
        engine: process.versions.v8,
        kind: "semantic-page",
        inherited: result,
        semanticContext,
        regionKey: options.regionKey,
        analysisKey: options.analysisKey,
        codeKey: options.codeKey,
      };
      tasks.set(ordinal, {
        kind: "pending",
        input: await store.put(serialize(data)),
        sourcePosition: result.block.sourcePosition,
      });
    }
  const resolved = parts.map((part) =>
    part.kind !== "slot"
      ? part
      : inherited.get(part.ordinal)?.semanticPage
        ? { kind: "ready", result: inherited.get(part.ordinal) }
        : tasks.get(part.ordinal),
  );
  if (resolved.some((part) => !part)) throw invalid("draft region order lost");
  const value = {
    version: 1,
    kind: "development-demand",
    document,
    sourceDigest,
    analysisKey: options.analysisKey,
    implementation: digest(canonical([options.regionKey, options.analysisKey, options.codeKey])),
    parts: resolved,
  };
  const plan = syntaxIndex ? demandContributions.capture(value, syntaxIndex, options.onWork) : value;
  // A scoped draft is an in-process contribution, not a standalone document.
  // Persist only the combined generation root, never a disposable local root.
  const reference =
    fragment && demandContributions.has(plan)
      ? captureDemandFragment(plan)
      : await publishDemandPlan(store, plan, options);
  onCaptured?.(reference, tasks);
  return reference;
}
