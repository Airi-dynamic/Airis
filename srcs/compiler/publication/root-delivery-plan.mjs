import { keyOf } from "../storage/content-identity.mjs";
import { explainQueryTransition } from "../kernel/query-explanation.ts";

/** The root host selects the same producer recipes as other consumers.
 * A host epoch is observation evidence, never a producer dependency. */
export function rootDeliveryInputs(keys, source) {
  return {
    ...(source === undefined ? {} : { intro: keyOf("intro-delivery/1", keys.intro, source) }),
    portal: keyOf("portal-delivery/1", keys.portal),
  };
}
export function rootDeliveryPlan(
  previous,
  inputs,
  { partial = false, force = false, isolated = false } = {},
) {
  // Collection builds can refresh the shared portal without auditing an
  // unrelated intro. Isolated document products never acquire site roots.
  const selected = isolated
    ? []
    : partial
      ? ["portal", ...("intro" in inputs ? [] : ["intro"])]
      : ["intro", "portal"];
  const accepted = partial || isolated ? { ...previous?.producerInputs } : { ...inputs };
  const retired = [];
  for (const name of selected) {
    if (Object.hasOwn(inputs, name)) accepted[name] = inputs[name];
    else {
      if (previous?.producerInputs?.[name] !== undefined || previous?.producerOutputs?.[name])
        retired.push(name);
      delete accepted[name];
    }
  }
  const rebuild = force || !previous?.producerOutputs;
  const changes = Object.fromEntries(
    selected.map((name) => [
      name,
      Object.hasOwn(inputs, name) && (rebuild || previous?.producerInputs?.[name] !== inputs[name]),
    ]),
  );
  const input = isolated ? (previous?.input ?? null) : keyOf("root-delivery/1", accepted);
  return {
    input,
    inputs: accepted,
    retired,
    changes,
    changed:
      !isolated && (input !== previous?.input || retired.length > 0 || Object.values(changes).some(Boolean)),
  };
}
export function explainRootDelivery(previous, plan) {
  if (!previous?.producerInputs) return { available: false, reason: "prior-observations-unavailable" };
  const trace = (key, inputs, event) => ({
    query: "root-plan",
    version: 1,
    key,
    event,
    resultDigest: null,
    cache: null,
    elapsedMs: null,
    dependencies: Object.entries(inputs).map(([key, digest]) => ({ kind: "input", key, digest })),
  });
  return {
    available: true,
    ...explainQueryTransition(
      trace(previous.input, previous.producerInputs, "reused"),
      trace(plan.input, plan.inputs, "computed"),
    ),
  };
}
