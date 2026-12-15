import { keyOf } from "../../storage/content-identity.mjs";
import { explainQueryTransition } from "../../kernel/query-explanation.ts";

/** Planning observations use the kernel's trace/explanation format. These
 * facts explain dependency changes; they grant neither a cache hit nor an
 * artifact receipt. An older receipt without observations stays unknown. */
export function collectionInputFields({ algorithm, config, search, documents, images, symbols, navigation }) {
  return Object.freeze({
    ...collectionAlgorithmFields(algorithm),
    configuration: keyOf(config),
    search: keyOf(search),
    documents: keyOf(documents),
    images: keyOf(images),
    symbols: keyOf(symbols),
    navigation: keyOf(navigation),
  });
}

export function collectionAlgorithmFields(algorithm) {
  const fields = [];
  for (const [name, value] of Object.entries(algorithm)) {
    if (name === "document")
      for (const [stage, identity] of Object.entries(value))
        fields.push(["algorithm.document." + stage, keyOf(identity)]);
    else fields.push(["algorithm." + name, keyOf(value)]);
  }
  return Object.fromEntries(fields);
}

export function collectionInputKey(fields) {
  return keyOf("collection-input/2", fields);
}
export function explainCollectionInput(id, before, current) {
  if (!before?.inputFields)
    return {
      collection: id,
      available: false,
      reason: "prior-observations-unavailable",
    };
  const trace = (input, event) => ({
    query: "collection-plan/" + id,
    version: 1,
    key: input.input,
    resultDigest: null,
    cache: null,
    event,
    elapsedMs: null,
    dependencies: Object.entries(input.inputFields).map(([key, digest]) => ({
      kind: "input",
      key,
      digest,
    })),
  });
  return {
    collection: id,
    available: true,
    ...explainQueryTransition(trace(before, "reused"), trace(current, "computed")),
  };
}
