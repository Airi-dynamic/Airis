/** Empty UI results do not prove successful empty language-service queries. */
export function unsampledRelationStatus(states) {
  if (
    !Array.isArray(states) ||
    !states.length ||
    states.some((state) => !["queried-empty", "unsupported"].includes(state))
  )
    return null;
  if (states.every((state) => state === "queried-empty")) return "not-sampled-queried-empty";
  if (states.every((state) => state === "unsupported")) return "not-sampled-unsupported";
  return "not-sampled-empty-or-unsupported";
}
