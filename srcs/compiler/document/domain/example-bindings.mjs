import fs from "node:fs";
import path from "node:path";
import { fileStamp } from "../../../src/shared/file-stat.mjs";
import {
  captureCompileOptions,
  deriveCompileOptions,
  prepareCompileRequest,
} from "../../execution/compile-request.mjs";
import { createDocumentSyntax, readDocumentSyntax } from "../syntax/document-syntax.mjs";
import { analyzeCodeDisplay } from "../../../scripts/authoring/comments/code-annotation-model.mjs";
import { scanRenderedMarkdownFences } from "../../../scripts/authoring/comments/rendered-fence-inventory.mjs";
import { jsonTree } from "./example-json.mjs";

/** Borrow author nodes without reparsing or extracting lines from container text. */
function bindings(source, syntaxInput) {
  const found = [];
  for (const fence of scanRenderedMarkdownFences(source, readDocumentSyntax(syntaxInput, source))) {
    const asset = /(?:^|\s)example-asset=(\S+)/u.exec(fence.meta)?.[1];
    if (asset) found.push({ ...fence, asset });
  }
  return found;
}

export const hasDocumentExampleBindings = (source, syntaxInput) =>
  /(?:^|\s)example-asset=/u.test(source) && bindings(source, syntaxInput).length > 0;

const unsafeRelative = (value) =>
  typeof value !== "string" ||
  !value ||
  path.isAbsolute(value) ||
  value.split(/[\\/]/u).some((part) => !part || part === ".." || part === ".");

/** exampleRoot is the project-relative path of the collection's declared
 * `examples` source. Every segment from the project root is checked, so a
 * collection cannot redirect its examples through a symlink. */
export function safeExamplePathSync(root, exampleRoot, relative) {
  if (unsafeRelative(exampleRoot)) throw Error("集合未声明 examples 或示例目录不安全: " + exampleRoot);
  if (unsafeRelative(relative)) throw Error("unsafe example path: " + relative);
  let target = path.resolve(root);
  for (const part of [...exampleRoot.split("/"), ...relative.split("/")]) {
    target = path.join(target, part);
    if (fs.lstatSync(target).isSymbolicLink()) throw Error("example path is a symlink: " + target);
  }
  return target;
}

/** Per-document whitelist of example bytes, captured with the owning collection's root. */
export function captureDocumentExampleAssets(source, root, exampleRoot, syntaxInput) {
  if (!/(?:^|\s)example-asset=/u.test(source)) return undefined;
  const uses = bindings(source, syntaxInput ?? createDocumentSyntax(source));
  if (!uses.length) return undefined;
  const exampleAssets = Object.create(null);
  for (const { asset } of uses)
    if (!Object.hasOwn(exampleAssets, asset)) exampleAssets[asset] = captureAsset(root, exampleRoot, asset);
  return exampleAssets;
}

function captureAsset(root, exampleRoot, asset) {
  let descriptor;
  try {
    const file = safeExamplePathSync(root, exampleRoot, asset);
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) throw Error("example asset is not a regular file: " + asset);
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor, { bigint: true });
    // Recheck path policy and identity as well as the opened descriptor.
    const current = fs.statSync(safeExamplePathSync(root, exampleRoot, asset), { bigint: true });
    if (
      fileStamp(before) !== fileStamp(after) ||
      fileStamp(after) !== fileStamp(current) ||
      BigInt(bytes.length) !== after.size
    )
      throw Error("example asset changed while capturing input: " + asset);
    return { present: true, text: bytes.toString("utf8") };
  } catch (error) {
    return { present: false, error: error.message };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

/** Synchronous entry capture. A supplied table is a whitelist, never a hint to
 * fall back to mutable disk. Missing inputs are captured too, and can retry on
 * the next invocation; no persistent success/failure cache is introduced.
 * Without options.exampleRoot every binding is captured as a clear failure:
 * the framework owns no default example directory. */
export function captureDocumentExampleInputs(source, options = {}, root) {
  const captured = captureCompileOptions(options);
  captured.signal?.throwIfAborted();
  captured.assertCurrentInput?.();
  if (captured.exampleAssets !== undefined || !/(?:^|\s)example-asset=/u.test(source)) return captured;
  const syntaxInput = captured.syntaxInput ?? createDocumentSyntax(source, captured);
  const exampleAssets = captureDocumentExampleAssets(source, root, captured.exampleRoot, syntaxInput);
  captured.assertCurrentInput?.();
  return deriveCompileOptions(captured, exampleAssets ? { syntaxInput, exampleAssets } : { syntaxInput });
}

export async function checkCapturedExampleBindings(source, { syntaxInput, exampleAssets, domainRuntime }) {
  const { projectExampleJson, exampleAssetText, validateExampleValue } =
    domainRuntime ?? (await import("../../kernel/index.ts")).semanticKernel;
  if (
    ![projectExampleJson, exampleAssetText, validateExampleValue].every(
      (value) => typeof value === "function",
    )
  )
    throw Error("compiler kernel is missing example validation capabilities");
  const failures = [];
  for (const binding of bindings(source, syntaxInput)) {
    const { asset, meta, lang, value: text, line, closed } = binding;
    try {
      if (!closed) throw Error("unclosed example binding fence");
      if (lang !== "json") throw Error("example-asset currently requires a JSON excerpt");
      const expected = projectExampleJson(
        jsonTree(exampleAssetText(exampleAssets, asset)).value,
        /(?:^|\s)example-pointer=(\S*)/u.exec(meta)?.[1] ?? "",
        /(?:^|\s)example-fields=(\S+)/u.exec(meta)?.[1],
      );
      const actual = jsonTree(analyzeCodeDisplay({ text, language: "json", meta }).sourceText).value;
      validateExampleValue(actual, expected);
    } catch (error) {
      failures.push({ line, message: error.message });
    }
  }
  return failures;
}

/** Source-tool compatibility entry, sharing capture and the frozen read contract. */
export async function checkExampleBindings(source, root, exampleRoot) {
  const captured = captureDocumentExampleInputs(source, { exampleRoot }, root);
  if (captured.exampleAssets === undefined) return [];
  const request = await prepareCompileRequest(source, captured, { symbolsSupported: false });
  const failures = await checkCapturedExampleBindings(request.source, request.options);
  request.environment.assertCurrent();
  return failures;
}
