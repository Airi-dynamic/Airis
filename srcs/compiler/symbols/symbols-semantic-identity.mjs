/** Semantic inputs, query selection and physical bindings are separate objects.
 * Callers must verify the inventory before constructing this identity. Unknown
 * configuration fields remain conservative inputs; unknown paths are not erased. */
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { keyOf } from "../storage/content-identity.mjs";
import { relativePath } from "./symbols-contract.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
export function lspClientCapabilities(reader) {
  return {
    window: { workDoneProgress: true },
    workspace: { configuration: true, workspaceFolders: true },
    textDocument: {
      hover: { contentFormat: ["markdown", "plaintext"] },
      definition: { linkSupport: true },
      declaration: { linkSupport: true },
      typeDefinition: { linkSupport: true },
      implementation: { linkSupport: true },
      ...(reader
        ? {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            inlayHint: { dynamicRegistration: false },
            callHierarchy: { dynamicRegistration: false },
            typeHierarchy: { dynamicRegistration: false },
          }
        : {}),
    },
  };
}
function transform(value, string) {
  if (typeof value === "string") return string(value);
  if (Array.isArray(value)) return value.map((item) => transform(item, string));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transform(item, string)]));
  return value;
}
export function sourceSnapshotIdentity(snapshot) {
  const files = Object.entries(snapshot.files ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, file]) => {
      relativePath(name, "semantic source");
      if (!hash(file.hash) || !Number.isSafeInteger(file.bytes) || file.bytes < 0)
        throw Error("unverified semantic source inventory: " + name);
      return [name, file.hash, file.bytes, file.mode ?? null];
    });
  if (!files.length) throw Error("empty semantic source inventory");
  const opaque = (snapshot.opaque ?? [])
    .map((file) => {
      relativePath(file.path, "opaque semantic input");
      const content = hash(file.hash)
        ? ["sha256", file.hash]
        : /^[a-f0-9]{40}$/u.test(file.gitObject ?? "")
          ? ["git-blob-sha1", file.gitObject]
          : null;
      if (!content) throw Error("unverified opaque semantic input");
      return [file.path, content, file.mode ?? null];
    })
    .sort(([a], [b]) => a.localeCompare(b));
  return { schema: "SourceSnapshot/1", identity: keyOf("SourceSnapshot/1", files, opaque), files, opaque };
}

export function createLspSemanticIdentity({
  snapshot,
  configuration,
  directory,
  language,
  toolchain,
  capabilities,
  openedSources,
}) {
  if (!path.isAbsolute(directory) || !hash(configuration.server?.sha256) || !toolchain?.roots?.length)
    throw Error("semantic context needs a frozen workspace and runtime inventory");
  const source = sourceSnapshotIdentity(snapshot),
    roots = [[directory, "@workspace"]];
  for (const [index, root] of toolchain.roots.entries()) {
    if (
      !path.isAbsolute(root.root) ||
      !Array.isArray(root.files) ||
      !hash(root.digest) ||
      keyOf(root.files) !== root.digest
    )
      throw Error("unverified semantic runtime inventory");
    roots.push([root.root, "@runtime/" + index]);
  }
  for (const [index, [file, sha]] of (configuration.derivedCriticalInputs ?? []).entries()) {
    if (!path.isAbsolute(file) || !hash(sha)) throw Error("unverified derived semantic input");
    roots.push([file, "@derived/" + index + "/" + sha]);
  }
  const replacements = roots
    .flatMap(([physical, logical]) => [
      [pathToFileURL(physical).href, "frozen:" + logical],
      [physical, logical],
    ])
    .sort(([a], [b]) => b.length - a.length)
    .map(([physical, logical]) => [
      new RegExp(`(^|[=\\s:"'(])${escape(physical)}(?=$|[/\\s:"'?#)])`, "gu"),
      logical,
    ]);
  const normalize = (value) =>
    transform(value, (string) => {
      for (const [pattern, logical] of replacements)
        string = string.replace(pattern, (_match, prefix) => prefix + logical);
      return string;
    });
  const {
    adapterSha256,
    candidateToolSha256,
    queryCacheDirectory,
    onProgress,
    signal,
    scope,
    options,
    rawToolchain,
    projectBuildFiles,
    ...compiler
  } = configuration;
  const { sourceAsset, ...server } = compiler.server;
  const { readerFeatures, theme, pageSize, ...otherOptions } = options ?? {};
  compiler.server = server;
  compiler.options = otherOptions;
  // Time budgets affect completion, never the service's semantic answer.
  for (const key of ["requestTimeoutMs", "initializeTimeoutMs", "indexTimeoutMs", "diagnosticTimeoutMs"])
    delete compiler[key];
  const buildInputs = (proof) => {
    const { project, snapshot, revision, ...inputs } = proof ?? {};
    return inputs;
  };
  const {
    project: inventoryProject,
    snapshot: inventorySnapshot,
    revision: inventoryRevision,
    projectBuildFiles: runtimeBuildFiles,
    ...runtimeContext
  } = toolchain.context ?? {};
  if (runtimeBuildFiles) runtimeContext.projectBuildFiles = buildInputs(runtimeBuildFiles);
  const buildContext = buildInputs(projectBuildFiles);
  const runtime = normalize(toolchain.roots.map((root) => root.files));
  const open = [...new Set(openedSources ?? [])].sort();
  if (!open.length || open.some((name) => !Object.hasOwn(snapshot.files, name)))
    throw Error("semantic context needs the exact authored open set");
  const inputs = normalize({
    source: source.identity,
    language,
    compiler,
    runtime,
    runtimeContext,
    buildContext,
    capabilities,
    syntax: {
      openedSources: open,
      importedGo: scope?.cacheImportedGoSyntax === true,
      importedPython: scope?.cacheImportedPythonSyntax === true,
    },
  });
  const compilation = {
    schema: "CompilationContext/1",
    identity: keyOf("CompilationContext/1", inputs),
    inputs,
  };
  const queryPlan = {
    schema: "QueryPlan/1",
    identity: keyOf("QueryPlan/1", compilation.identity, scope ?? {}, readerFeatures ?? null),
    context: compilation.identity,
    scope: scope ?? {},
    readerFeatures: readerFeatures ?? null,
  };
  const external = new Map(
    Object.entries(snapshot.externalLocations ?? {}).map(([absolute, name]) => [name, absolute]),
  );
  const bindings = {
    schema: "RawCaptureBindings/1",
    context: compilation.identity,
    files: Object.fromEntries(
      source.files.map(([name, sha]) => [
        name,
        { hash: sha, uri: pathToFileURL(external.get(name) ?? path.resolve(directory, name)).href },
      ]),
    ),
  };
  return { source, compilation, queryPlan, bindings };
}

/** Only authenticated source URI fields are translated. Text, JSON-RPC ids,
 * opaque data and the original capture remain unchanged. */
export function createLspCaptureRebaser(previous, current) {
  if (
    previous?.schema !== "RawCaptureBindings/1" ||
    current?.schema !== "RawCaptureBindings/1" ||
    previous.context !== current.context
  )
    throw Error("raw response compilation context mismatch");
  const mapping = new Map();
  for (const [name, file] of Object.entries(previous.files ?? {})) {
    const target = current.files[name];
    if (!target || target.hash !== file.hash) throw Error("raw source binding changed: " + name);
    mapping.set(file.uri, target.uri);
  }
  // Copy on write: most responses contain no URI that changes, and rebuilding
  // every object of every replayed response dominated the collector's thread.
  const visit = (item, key) => {
    if (key === "data") return item;
    if (Array.isArray(item)) {
      let copy;
      for (let index = 0; index < item.length; index++) {
        const value = visit(item[index], key);
        if (value !== item[index]) (copy ??= item.slice())[index] = value;
      }
      return copy ?? item;
    }
    if (item && typeof item === "object") {
      let copy;
      for (const name of Object.keys(item)) {
        const value = visit(item[name], name);
        if (value !== item[name]) (copy ??= { ...item })[name] = value;
      }
      return copy ?? item;
    }
    if ((key === "uri" || key === "targetUri") && typeof item === "string") {
      if (mapping.has(item)) return mapping.get(item);
      if (item.startsWith("file:")) {
        // Percent-encoding spelling is not a different file identity.
        const parsed = new URL(item),
          canonical = pathToFileURL(fileURLToPath(parsed));
        const rebased = mapping.get(canonical.href);
        if (rebased) {
          const result = new URL(rebased);
          result.search = parsed.search;
          result.hash = parsed.hash;
          return result.href;
        }
      }
    }
    return item;
  };
  return visit;
}
