import { normalizeSearchChunks, hashText } from "../../../src/shared/search/search-core.mjs";
import { nativeUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { nativeSearchUnitFacts } from "./search-unit-facts.mjs";

// Runtime bindings certify a text observation, not a serialized analysis flag.
// Mutation and transported/forged nodes fall back to the shared normalizer.
const observations = new WeakMap(),
  bindings = new WeakMap();
export function bindSearchNormalization(node, event, scope = null, native = null) {
  if (typeof node.value !== "string" || node.value !== event.text)
    throw Error("invalid search text observation");
  // These events were produced from projectSearch's normalized text and are
  // already persisted in the current authenticated unit facts. Check the real
  // content certificate and exact event slot; a transported flag cannot opt in.
  const canonical =
    event.kind === "segment" &&
    Number.isSafeInteger(native?.slot) &&
    native.slot >= 0 &&
    native.value?.events?.[native.slot] === event &&
    (nativeUnitDelivery(native.value, native.proof) || nativeSearchUnitFacts(native.value, native.proof));
  bindings.set(node, { event, source: node.value, scope, canonical });
}
export function searchObservationScope(node) {
  const binding = bindings.get(node);
  return binding && binding.source === node.value && binding.source === binding.event.text
    ? binding.scope
    : null;
}
export function readSearchNormalization(chunks, refs, work) {
  if (chunks.length !== 1 || refs.length !== 1 || chunks[0].breakBefore) return null;
  const binding = bindings.get(refs[0]);
  if (
    !binding ||
    refs[0].value !== binding.source ||
    chunks[0].text !== binding.source ||
    binding.event.text !== binding.source
  )
    return null;
  let observation = observations.get(binding.event);
  if (!observation || observation.source !== binding.source) {
    if (binding.canonical) {
      // Normalization is idempotent; reuse the producer's actual canonical
      // text. Native stable IDs need no text hash. Unowned consumers request it
      // lazily through the same shared hash function when they genuinely need it.
      const text = binding.source;
      let hash;
      observation = {
        source: text,
        result: Object.freeze({
          text,
          get hash() {
            return (hash ??= hashText(text));
          },
        }),
      };
      if (work) {
        work.searchTextAnalysesReused++;
        work.searchTextFactsRestored = (work.searchTextFactsRestored ?? 0) + 1;
      }
    } else {
      const text = normalizeSearchChunks(chunks, false).text;
      observation = { source: binding.source, result: Object.freeze({ text, hash: hashText(text) }) };
      if (work) {
        work.searchTextAnalysesComputed++;
        work.searchTextCodeUnitsAnalyzed += binding.source.length;
      }
    }
    observations.set(binding.event, observation);
  } else if (work) work.searchTextAnalysesReused++;
  return observation.result;
}
