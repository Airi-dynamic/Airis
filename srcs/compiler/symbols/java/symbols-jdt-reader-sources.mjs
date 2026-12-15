/** JDT attached-source adapter. Physical JDK source files must not be imported
 * as independent compilation units: that corrupts subsequent call searches.
 * Only actual server-supplied class URIs and exact frozen source bytes qualify. */
import path from "node:path";
import { digest } from "../../storage/content-identity.mjs";
import { protocolSourceUris } from "../lsp/symbols-lsp-sources.mjs";

export function jdtReaderSources({ sources, sourceUri, isLibrary, preflight = async () => null }) {
  const byHash = new Map(),
    pending = new Map(),
    unavailable = new Map();
  for (const source of sources.values()) {
    const entries = byHash.get(source.hash) ?? [];
    entries.push(source);
    byHash.set(source.hash, entries);
  }
  const resolve = async (uri, query, registry) => {
    if (!uri?.startsWith("jdt:")) return null;
    const known = registry.lookup(uri);
    if (known) return known;
    if (!pending.has(uri))
      pending.set(
        uri,
        (async () => {
          const boundary = await preflight(uri, query);
          if (boundary) {
            unavailable.set(uri, boundary);
            return null;
          }
          const text = await query("java/classFileContents", { uri });
          if (text === null) return null;
          if (typeof text !== "string") throw Error("JDT omitted actual attached-source content");
          const responseHash = digest(text),
            matches = byHash.get(responseHash) ?? [];
          if (matches.length !== 1) return null; // Unfrozen or ambiguous: not a decompiled guess.
          const source = matches[0];
          registry.register({
            uri,
            file: source.name,
            hash: source.hash,
            kind: "compiled-attached-source",
            witness: { method: "java/classFileContents", responseHash },
          });
          return source;
        })(),
      );
    return pending.get(uri);
  };
  return {
    async prepare({ query, registry, selected }) {
      for (const name of selected) {
        if (!isLibrary(name)) continue;
        let uri = sourceUri(name);
        let source = await resolve(uri, query, registry);
        if (source?.name !== name) {
          const label = path.posix.basename(name, ".java");
          const symbols = await query("workspace/symbol", { query: label });
          if (!Array.isArray(symbols)) throw Error("JDT binary symbol lookup omitted its real result");
          const matches = new Set();
          for (const symbol of symbols) {
            if (symbol.name !== label || !symbol.location?.uri?.startsWith("jdt:")) continue;
            const candidate = symbol.location.uri;
            const mapped = await resolve(candidate, query, registry);
            if (mapped?.name === name) matches.add(candidate);
          }
          if (matches.size !== 1) {
            unavailable.set(name, {
              reason: matches.size
                ? "ambiguous-importing-binary-context"
                : "frozen-attached-source-unavailable",
            });
            continue;
          }
          uri = [...matches][0];
          source = registry.lookup(uri);
        }
        const binding = registry.bindings.get(uri);
        if (!binding || source?.name !== name) throw Error("JDT reader compiler source binding mismatch");
        registry.register(binding, { preferred: true });
      }
    },
    async response({ response, query, registry }) {
      for (const uri of protocolSourceUris(response)) await resolve(uri, query, registry);
    },
    boundary: (name) => unavailable.get(name) ?? null,
  };
}
