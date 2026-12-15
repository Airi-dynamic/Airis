import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, lstat, realpath } from "node:fs/promises";
import { digest, keyOf } from "../../storage/content-identity.mjs";
const execute = promisify(execFile);
const script = fileURLToPath(new URL("./clangd-lexical.py", import.meta.url));
export const CLANGD_LEXICAL_VERSION = "17.0.6";
export const CLANGD_LEXICAL_LIBRARY_SHA256 =
  "e725fa630900a89502a7c105e1a46bd4bcdbe393984e6e18f5e2a28df905a5bd";
const verified = new Map();

export function lexicalPositions(tokens, text) {
  const bytes = Buffer.from(text),
    starts = [0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) starts.push(i + 1);
  return tokens.map(({ start, end, kind }) => {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      end > bytes.length
    )
      throw Error("Invalid compiler lexical token extent");
    let left = 0,
      right = starts.length;
    while (left + 1 < right) {
      const middle = (left + right) >>> 1;
      if (starts[middle] <= start) left = middle;
      else right = middle;
    }
    const prefix = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(starts[left], start));
    const spelling = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, end));
    return { line: left, character: prefix.length, length: spelling.split("\n")[0].length, kind };
  });
}
export async function prepareClangdLexicalTool({ cache, config = {} }) {
  const version = config.toolVersion ?? CLANGD_LEXICAL_VERSION;
  if (version !== CLANGD_LEXICAL_VERSION) throw Error("Unsupported compiler lexical tool version");
  const tool = config.directory ?? path.join(cache, "tools", `libclang-${version}`);
  if (
    config.directory !== undefined &&
    (typeof tool !== "string" ||
      !path.isAbsolute(tool) ||
      path.resolve(tool) !== tool ||
      (await realpath(tool)) !== tool ||
      !/^[a-f0-9]{64}$/u.test(config.bindingsSha256 ?? ""))
  )
    throw Error("source-built lexical runtime requires an exact directory and bindings digest");
  const library = path.join(tool, "clang/native/libclang.so");
  const info = await lstat(library, { bigint: true }).catch(() => {
    throw Error(
      `Install locked libclang ${version} into ${tool} before indexing; compiler lexical coverage cannot be silently omitted`,
    );
  });
  if (config.directory !== undefined && (!info.isFile() || (await realpath(library)) !== library))
    throw Error("unsafe compiler lexical library");
  const expected = config.librarySha256 ?? CLANGD_LEXICAL_LIBRARY_SHA256;
  const bindings = [];
  if (config.bindingsSha256 !== undefined)
    for (const name of ["__init__.py", "cindex.py", "enumerations.py"]) {
      const file = path.join(tool, "clang", name),
        info = await lstat(file, { bigint: true });
      if (!info.isFile() || (await realpath(file)) !== file) throw Error("unsafe compiler lexical bindings");
      bindings.push({
        name,
        file,
        stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String),
      });
    }
  const identity = keyOf(
    library,
    [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String),
    expected,
    config.bindingsSha256,
    bindings,
  );
  if (!verified.has(identity)) {
    const verification = (async () => {
      if (digest(await readFile(library)) !== expected)
        throw Error("Compiler lexical library digest differs from lock");
      if (
        bindings.length &&
        keyOf(
          "libclang-python-bindings/1",
          await Promise.all(bindings.map(async ({ name, file }) => [name, digest(await readFile(file))])),
        ) !== config.bindingsSha256
      )
        throw Error("Compiler lexical bindings digest differs from lock");
    })();
    if (verified.size >= 128) verified.clear();
    verified.set(identity, verification);
    void verification.catch(() => verified.delete(identity));
  }
  await verified.get(identity);
  return { tool, library, version, identity };
}
export async function compilerLexicalCandidates({ cache, file, text, language, config = {} }) {
  const prepared = await prepareClangdLexicalTool({ cache, config });
  const { tool, library, version } = prepared;
  const { stdout } = await execute(
    config.command ?? "python3",
    [script, file, version, language === "c" ? "c" : "c++", library],
    {
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PYTHONPATH: tool, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  if ((await prepareClangdLexicalTool({ cache, config })).identity !== prepared.identity)
    throw Error("Compiler lexical inputs changed while tokenizing");
  const result = JSON.parse(stdout);
  if (result.version !== version || !Array.isArray(result.tokens))
    throw Error("Invalid lexical compiler response");
  return lexicalPositions(result.tokens, text);
}
