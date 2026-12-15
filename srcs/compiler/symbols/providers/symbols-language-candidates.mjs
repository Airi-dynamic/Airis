import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest } from "../../storage/content-identity.mjs";
import {
  CANDIDATE_LANGUAGES,
  preparePythonCandidates,
} from "../../index/python/index-python-candidates-installation.mjs";

const script = fileURLToPath(new URL("./semantic-candidates.py", import.meta.url));
/** One sequential grammar stream per capture. The worker still hashes each
 * source and grammar and creates a fresh tree. It never sees LSP answers. */
export function createCandidateParser() {
  let child, replies, closed, failure;
  let stderr = "";
  function start(command) {
    child = spawn(command, [script], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    replies = child.stdout[Symbol.asyncIterator]();
    closed = once(child, "close").catch((error) => {
      failure = error;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text) => {
      stderr = (stderr + text).slice(-8192);
    });
    child.stdin.on("error", (error) => {
      failure ??= error;
      child.kill();
    });
  }
  async function analyze(file, language, sourceSha256) {
    if (!CANDIDATE_LANGUAGES.includes(language)) throw Error(`no frozen candidate grammar: ${language}`);
    const runtime = await preparePythonCandidates();
    if (!child) start(runtime.command);
    const request = {
      file,
      language,
      sourceSha256,
      grammarSha256: runtime.grammarSha256[language],
      embeddedGrammarSha256: runtime.grammarSha256.typescript,
    };
    // One request at a time, so the final newline ends the current reply.
    const timer = setTimeout(() => {
      failure = Error("candidate grammar timed out: " + file);
      child.kill("SIGKILL");
    }, 60000);
    try {
      child.stdin.write(JSON.stringify(request) + "\n");
      const chunks = [];
      let size = 0;
      for (;;) {
        const { value, done } = await replies.next();
        if (done) {
          await closed;
          throw failure ?? Error(`candidate grammar failed for ${file}: ${stderr}`);
        }
        size += value.length;
        if (size > 32 * 1024 ** 2) throw Error("grammar candidate response too large: " + file);
        chunks.push(value);
        if (value.at(-1) === 10) break;
      }
      const result = JSON.parse(Buffer.concat(chunks, size).toString());
      if (result.version !== 1 || !Array.isArray(result.candidates) || !Array.isArray(result.declarations))
        throw Error("invalid grammar candidate response");
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  return { analyze, close: () => child?.kill() };
}

export async function candidateToolDigest(root, { signal } = {}) {
  const runtime = await preparePythonCandidates(root, { signal });
  return digest(
    Buffer.concat([
      await readFile(script),
      await readFile(fileURLToPath(import.meta.url)),
      Buffer.from(JSON.stringify([runtime.recipeSha256, runtime.grammarSha256])),
    ]),
  );
}
