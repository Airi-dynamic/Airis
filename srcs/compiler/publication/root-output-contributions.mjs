import { composeOutputManifests } from "../output/output-manifest.mjs";
import { retainDocumentRootOutputs } from "../document/page/document-release-resources.mjs";
import { readerStyleBodyPattern } from "../renderer/assets/shared-resources.mjs";

/** Receipts keep the output claims of each root producer. Replacing a claim
 * retires its previous resources; unchanged consumers keep their own claims.
 * Missing ownership evidence in a partial build cannot authorize deletion.
 * A complete root replan replaces that unresolved claim with real producers. */
export function rootOutputContributions(previous, { partial, previousBatch } = {}) {
  const contributions = previous?.producerOutputs
    ? { ...previous.producerOutputs }
    : previous && partial
      ? { unresolved: previous.outputs }
      : {};
  // The retired executable producer never owns current site outputs.
  delete contributions.cli;
  if (contributions.unresolved)
    if (!partial) delete contributions.unresolved;
    else contributions.unresolved = retainDocumentRootOutputs(contributions.unresolved, previousBatch);
  return contributions;
}

export function retainReaderStyles(previous, updates, collections) {
  const bindings = new Set(Object.values(collections).map((owner) => owner.browserBindings?.files.css));
  const references = {};
  for (const source of [previous ?? {}, updates ?? {}])
    for (const [file, body] of Object.entries(source)) {
      const parent = readerStyleBodyPattern.exec(file);
      if (parent) {
        const binding = parent[1] + ".js";
        if (bindings.has(binding) && (source === updates || !Object.hasOwn(updates ?? {}, binding)))
          references[file] = body;
      } else if (bindings.has(file)) references[file] = body;
    }
  return references;
}

export function rootResourceClosure(contributions, collections, previousOutputs = {}, metadata = {}) {
  const { unresolved, ...producers } = contributions;
  const current = composeOutputManifests(
    ...Object.values(producers),
    metadata,
    ...Object.values(collections).map(
      (collection) =>
        collection.sharedOutputs ??
        Object.fromEntries(
          Object.entries(previousOutputs).filter(
            ([file, hash]) =>
              /^_assets\/[a-f0-9]{64}\.(?:css|js|woff2|txt|bin)$/.test(file) &&
              file
                .split("/")
                .at(-1)
                .startsWith(hash + "."),
          ),
        ),
    ),
  );
  return unresolved
    ? composeOutputManifests(
        Object.fromEntries(Object.entries(unresolved).filter(([file]) => !Object.hasOwn(current, file))),
        current,
      )
    : current;
}
