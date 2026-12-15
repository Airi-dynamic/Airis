import { ContentStore } from "../../storage/storage-access.mjs";

/** The Markdown pass marks excerpt occurrences before deferring their symbols.
 * A deferred region has no Markdown line, so only unplaced diagnostics can
 * still affect the resolver that runs there. */
export function regionSymbolInputs(symbols) {
  if (!symbols?.unverified?.length) return symbols;
  return { ...symbols, unverified: symbols.unverified.filter((item) => item.markdownLine === undefined) };
}

/** One serialized frozen context for admission and region producers. A unit
 * cannot be replaced by a reference before this dependency is known. */
export async function persistSemanticRegionContext(
  cacheRoot,
  symbols,
  citations,
  webNamespace = null,
  webLocation = null,
) {
  if (!cacheRoot) return null;
  return new ContentStore(cacheRoot).put(
    JSON.stringify({
      version: 1,
      symbols: regionSymbolInputs(symbols),
      citations,
      ...(webNamespace == null ? {} : { webNamespace }),
      ...(webLocation == null ? {} : { webLocation }),
    }),
  );
}
