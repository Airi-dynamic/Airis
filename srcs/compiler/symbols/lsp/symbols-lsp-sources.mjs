/** Explicit frozen file identity and backend document identity are different.
 * Never infer an alias from matching basenames, suffixes, or text alone. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { languageServerUriKey } from "./symbols-lsp.mjs";

export class FrozenLspSources {
  constructor(sources, aliases = []) {
    this.sources = sources;
    this.byName = new Map();
    this.byUri = new Map();
    this.preferred = new Map();
    this.bindings = new Map();
    for (const [absolute, source] of sources) {
      if (!path.isAbsolute(absolute) || this.byName.has(source.name))
        throw Error("ambiguous frozen LSP source identity");
      const uri = pathToFileURL(absolute).href;
      this.byName.set(source.name, { absolute, source });
      this.byUri.set(uri, source);
      this.preferred.set(source.name, uri);
    }
    for (const alias of aliases) this.register(alias);
  }
  register(binding, { preferred = false } = {}) {
    const target = this.byName.get(binding?.file);
    if (!target || target.source.hash !== binding.hash)
      throw Error("LSP source binding is not the exact frozen file identity");
    const uri = languageServerUriKey(binding.uri);
    if (!["snapshot-path-alias", "compiled-attached-source"].includes(binding.kind))
      throw Error("LSP source binding needs explicit provenance");
    if (
      binding.kind === "compiled-attached-source" &&
      (binding.witness?.method !== "java/classFileContents" ||
        binding.witness.responseHash !== binding.hash ||
        !uri.startsWith("jdt:"))
    )
      throw Error("compiled LSP source binding needs exact attached-source evidence");
    if (binding.kind === "snapshot-path-alias" && !uri.startsWith("file:"))
      throw Error("snapshot source alias must be a file URI");
    const existing = this.byUri.get(uri);
    if (existing && existing.name !== binding.file)
      throw Error("LSP document URI ambiguously identifies different frozen files");
    this.byUri.set(uri, target.source);
    this.bindings.set(uri, { ...binding, uri });
    if (preferred) this.preferred.set(binding.file, uri);
    return target.source;
  }
  lookup(uri) {
    if (typeof uri !== "string") return null;
    return this.byUri.get(languageServerUriKey(uri)) ?? null;
  }
  uri(name) {
    const uri = this.preferred.get(name);
    if (!uri) throw Error("LSP query source is not frozen");
    return uri;
  }
  metadata() {
    return {
      abi: "frozen-lsp-protocol-sources/1",
      primary: Object.fromEntries(
        [...this.byName].map(([name, entry]) => [name, pathToFileURL(entry.absolute).href]).sort(),
      ),
      bindings: [...this.bindings.values()].sort((a, b) => a.uri.localeCompare(b.uri)),
      preferred: Object.fromEntries(
        [...this.preferred]
          .filter(([name, uri]) => uri !== pathToFileURL(this.byName.get(name).absolute).href)
          .sort(),
      ),
    };
  }
}

/** Opaque server data is never interpreted or rewritten as a location. */
export function protocolSourceUris(value, out = new Set()) {
  if (Array.isArray(value)) for (const item of value) protocolSourceUris(item, out);
  else if (value && typeof value === "object")
    for (const [name, item] of Object.entries(value)) {
      if (name === "data") continue;
      if ((name === "uri" || name === "targetUri") && typeof item === "string") out.add(item);
      else protocolSourceUris(item, out);
    }
  return out;
}
