/** Exact native dependency AST, separate from authored compilation.
 * One SDK document at a time: native references include open library files.
 * Keeping unrelated SDK documents open makes answers depend on query order.
 * No old-process handles, edits, inferred diagnostics or syntax-only answers.
 */
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { lspReaderSource } from "../lsp/reader/symbols-lsp-reader.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isTestSource } from "../symbols-scope.mjs";
export const PYTHON_IMPORTED_SYNTAX_ABI = "basedpyright-imported-document-lease/1";
export const PYTHON_AUTHORED_AST_LIMIT = 128;
const SHA = "f200762078eb9880faf421a5b30f9ef3055b1d85c6f10780d75db4da8d8499f1";
const sessions = new WeakMap();

/** Freeze the whole authored open-document set before any semantic query.
 * Reached empty __init__.py files must not silently enlarge it halfway through.
 * This is not permission to open every SDK file or expand position coverage. */
export function frozenPythonAuthoredSyntaxNames(snapshot, { ownerOf, admitted = () => true } = {}) {
  if (typeof ownerOf !== "function" || !snapshot?.files || typeof admitted !== "function")
    throw Error("Python authored AST requires exact snapshot ownership");
  const names = Object.entries(snapshot.files)
    .filter(
      ([name, file]) =>
        file.language === "python" &&
        !name.startsWith("@dependencies/") &&
        !isTestSource(name, file) &&
        ownerOf(name).depth === 0 &&
        admitted(name),
    )
    .map(([name]) => name)
    .sort();
  if (!names.length || names.length > PYTHON_AUTHORED_AST_LIMIT)
    throw Error("Python authored AST exceeds explicit 128-file lease-context budget");
  for (const name of names)
    if (
      !/\.pyi?$/u.test(name) ||
      name.startsWith("/") ||
      name.split("/").some((part) => !part || part === ".." || part === ".") ||
      !/^[a-f0-9]{64}$/u.test(snapshot.files[name].hash ?? "")
    )
      throw Error("invalid frozen authored Python AST source");
  return names;
}

/** Explicit semantic opt-in, never a diagnostic or publication exception. */
export function pythonImportedSyntaxPolicyFor(configuration) {
  const value = configuration.scope?.cacheImportedPythonSyntax;
  if (value === undefined || value === false) return null;
  if (value !== true) throw Error("invalid imported Python AST policy");
  if (
    configuration.backend !== "basedpyright" ||
    configuration.language !== "python" ||
    configuration.server?.version !== "1.31.0" ||
    configuration.server.sha256 !== SHA ||
    !configuration.server.command?.endsWith("/node_modules/basedpyright/langserver.index.js") ||
    configuration.requireRuntimeInventory !== true ||
    !/^[a-f0-9]{64}$/u.test(configuration.server.sourceAsset?.sha256 ?? "") ||
    !configuration.options?.readerFeatures
  )
    throw Error("imported Python AST policy needs exact inventoried basedpyright and sealed reader inputs");
  return PYTHON_IMPORTED_SYNTAX_ABI;
}

export async function leaseFrozenPythonImportedSyntax(
  session,
  document,
  {
    configuration,
    projectContext,
    authoredSources,
    beforeSave,
    timeoutMs = 30000,
    signal,
    checkHealth = () => {},
  } = {},
) {
  if (
    configuration?.backend !== "basedpyright" ||
    configuration.language !== "python" ||
    configuration.server?.version !== "1.31.0" ||
    configuration.server.sha256 !== SHA ||
    !configuration.server.command?.endsWith("/node_modules/basedpyright/langserver.index.js") ||
    configuration.requireRuntimeInventory !== true ||
    !/^[a-f0-9]{64}$/u.test(configuration.server.sourceAsset?.sha256 ?? "")
  )
    throw Error("imported Python AST requires the exact inventoried basedpyright 1.31.0 context");
  if (
    typeof beforeSave !== "function" ||
    !/^[a-f0-9]{64}$/u.test(projectContext ?? "") ||
    !Array.isArray(authoredSources) ||
    !authoredSources.length ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120000
  )
    throw Error("imported Python AST needs a sealed bounded authored context");
  const authored = authoredSources
    .map((source) => [source.file, source.hash])
    .sort(([a], [b]) => a.localeCompare(b));
  if (
    new Set(authored.map(([file]) => file)).size !== authored.length ||
    authored.some(
      ([file, hash]) =>
        typeof file !== "string" ||
        !/\.pyi?$/u.test(file) ||
        file.startsWith("@dependencies/") ||
        file.startsWith("/") ||
        file.split("/").includes("..") ||
        !/^[a-f0-9]{64}$/u.test(hash ?? ""),
    )
  )
    throw Error("invalid authored Python AST context witnesses");
  if (
    typeof document?.file !== "string" ||
    !document.file.startsWith("@dependencies/") ||
    !/\.pyi?$/u.test(document.file) ||
    !document.uri?.startsWith("file:") ||
    typeof document.text !== "string" ||
    digest(document.text) !== document.hash
  )
    throw Error("imported Python AST source is not exact frozen SDK text");
  const coordinate = lspReaderSource(document.file, document.text, document.hash);
  const declaration = (configuration.server.sourceInputs ?? [])
    .filter(
      (input) =>
        input.language === "python" &&
        typeof input.prefix === "string" &&
        document.file.startsWith(input.prefix + "/"),
    )
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  if (
    !declaration ||
    !path.isAbsolute(declaration.root ?? "") ||
    pathToFileURL(path.join(declaration.root, document.file.slice(declaration.prefix.length + 1))).href !==
      document.uri
  )
    throw Error("imported Python AST URI is not bound to the frozen source declaration");
  let state = sessions.get(session);
  if (!state) {
    state = { active: null, versions: new Map() };
    sessions.set(session, state);
  }
  if (state.active)
    throw Error("an imported Python AST lease is already active; query order must not expand the context");
  const version = (state.versions.get(document.uri) ?? 0) + 1;
  state.versions.set(document.uri, version);
  const context = keyOf(
    PYTHON_IMPORTED_SYNTAX_ABI,
    projectContext,
    authored,
    document.file,
    document.hash,
    configuration.server.sha256,
    configuration.server.sourceAsset.sha256,
  );
  let opened = false;
  const release = () => {
    if (opened) {
      opened = false;
      session.notify("textDocument/didClose", { textDocument: { uri: document.uri } });
    }
    if (state.active === context) state.active = null;
  };
  const check = () => {
    if (signal?.aborted) throw signal.reason ?? Error("imported Python AST cancelled");
    checkHealth();
  };
  state.active = context;
  try {
    check();
    await beforeSave();
    check();
    opened = true;
    session.notify("textDocument/didOpen", {
      textDocument: { uri: document.uri, languageId: "python", version, text: document.text },
    });
    const deadline = Date.now() + timeoutMs;
    let diagnostic;
    for (;;) {
      check();
      const value = session.diagnostic(document.uri);
      // An unversioned didClose clear is NOT readiness for a reopened SDK AST.
      if (value?.version === version) {
        diagnostic = value;
        break;
      }
      if (Date.now() >= deadline) throw Error("fresh versioned imported Python AST diagnostics missing");
      await new Promise((resolve) => setTimeout(resolve, Math.min(20, timeoutMs)));
    }
    if (diagnostic.uri !== document.uri || !Array.isArray(diagnostic.diagnostics))
      throw Error("invalid imported Python AST diagnostic envelope");
    for (const item of diagnostic.diagnostics) {
      coordinate.range(item.range);
      if (
        typeof item.message !== "string" ||
        !item.message ||
        ![undefined, 1, 2, 3, 4].includes(item.severity) ||
        (item.severity === 1 &&
          (item.source !== "basedpyright" ||
            typeof item.code !== "string" ||
            !item.code.startsWith("report")))
      )
        throw Error("imported Python AST has malformed, syntax or foreign-service diagnostics");
    }
    await beforeSave();
    check();
    return {
      context,
      documentVersion: version,
      diagnostic,
      release,
      source: { file: document.file, hash: document.hash },
      authoredSources: authored,
      compilationStatus: "not-verified",
      boundary:
        "Exact frozen SDK AST in one explicitly leased open-document context; native diagnostics retained and not treated as authored compilation success. This lease alone does not attest normalized delivery, browser navigation or publication.",
    };
  } catch (error) {
    release();
    throw error;
  }
}
