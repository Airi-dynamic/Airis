/** A gopls session must keep its module, build views and imported file leases together. */
import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { compilerResources } from "../../execution/execution-access.mjs";
import { captureExecutionResources } from "../../execution/workers/capture-task-scheduler.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { relativePath } from "../symbols-contract.mjs";
import {
  goDiagnosticSyntaxBarrier,
  supportsGoDiagnosticSyntaxBarrier,
  supportsGoAuthoredDiagnosticBarrier,
  waitForVersionedGoDiagnostics,
} from "./go-syntax-document-barrier.mjs";

/** LSP workspace roots may be nested without changing snapshot-relative file
 * identities. Never point a server at a mutable directory outside the snapshot. */
export async function goWorkspaceRoot(directory, configuration, snapshot) {
  const module = configuration.module ?? ".";
  if (module === ".") return directory;
  relativePath(module, "Go LSP module path");
  const root = await realpath(directory),
    target = await realpath(path.join(directory, module));
  if (!target.startsWith(root + path.sep) || !(await stat(target)).isDirectory())
    throw Error("Go LSP module escapes frozen workspace");
  const name = `${module}/go.mod`,
    file = snapshot.files[name];
  if (!file || digest(await readFile(path.join(target, "go.mod"))) !== file.hash)
    throw Error("Go LSP module has no matching frozen go.mod");
  return target;
}

// Keep execution limits local to the server. Module preparation, compiler
// flags and the environment exposed as LSP initialization settings stay fixed.
export function goServerEnvironment(server, environment) {
  const env = { ...environment };
  const share = captureExecutionResources();
  if (share && env.GOMAXPROCS === undefined) {
    const inherited = Number(process.env.GOMAXPROCS);
    if (!inherited || inherited > share.workers) env.GOMAXPROCS = String(share.workers);
  }
  // This upstream server repeatedly type checks imported packages. Leave
  // the rest of its 4 GiB provider allowance for the host and native helpers.
  if (
    supportsGoAuthoredDiagnosticBarrier(server) &&
    compilerResources().memoryBytes >= 4 * 2 ** 30 &&
    (env.GOGC ?? process.env.GOGC) === undefined &&
    (env.GOMEMLIMIT ?? process.env.GOMEMLIMIT) === undefined
  ) {
    env.GOGC = "275";
    env.GOMEMLIMIT = "2560MiB";
  }
  return env;
}

/** Retain gopls's existing AST cache for one immutable imported file, without
 * admitting a new build view. Closing is idempotent, including failed setup.
 * Workspace package membership may grow while open; this is not evidence that
 * the dependency passed the authored-source compilation/diagnostic contract. */
export async function leaseImportedGoSyntax(lsp, document, request, expectedViews, readiness = {}) {
  const authoredAck = readiness.authored && supportsGoAuthoredDiagnosticBarrier(readiness.server);
  const transport =
    !readiness.authored && supportsGoDiagnosticSyntaxBarrier(readiness.server)
      ? goDiagnosticSyntaxBarrier(lsp, document, readiness.server.version, readiness.timeoutMs ?? 120000)
      : lsp;
  let opened = false;
  const release = () => {
    if (!opened) return;
    opened = false;
    transport.notify("textDocument/didClose", { textDocument: { uri: document.uri } });
  };
  const views = () => request("workspace/executeCommand", { command: "gopls.views", arguments: [] });
  const before = await views();
  if (!Array.isArray(before) || !before.length) throw Error("Go syntax lease has no importing build view");
  if (expectedViews && JSON.stringify(before) !== JSON.stringify(expectedViews))
    throw Error("Go syntax lease left the frozen build views before opening a document");
  try {
    transport.notify("textDocument/didOpen", { textDocument: { ...document, languageId: "go", version: 1 } });
    opened = true;
    if (authoredAck) await waitForVersionedGoDiagnostics(lsp, document.uri, 1, readiness.timeoutMs ?? 120000);
    else await transport.waitIdle(120000);
    const after = await views();
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw Error("Go syntax lease changed the importing build view");
    return {
      release,
      views: before,
      documentVersion: transport.documentVersion ?? 1,
      ...(transport.observation ? { readiness: transport.observation } : {}),
    };
  } catch (error) {
    release();
    throw error;
  }
}
