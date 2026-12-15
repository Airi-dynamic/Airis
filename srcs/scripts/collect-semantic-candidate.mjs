/** Explicit candidate input, complete receipt validation, then identical warm run.
 * This command never edits symbols.lock.json or chooses the newest cache. */
import path from "node:path";
import { readFile, access } from "node:fs/promises";
import { prebuildProject } from "../compiler/symbols/acceptance/symbols-prebuild.mjs";
import { cachePath } from "../compiler/storage/cache/cache-layout.mjs";
import { projectRequestKey } from "../compiler/symbols/symbols-contract.mjs";
import { atomicWrite, canonical, digest } from "../compiler/storage/store.mjs";
import { frozenCommandOrigin } from "../compiler/command/inputs/command-input-origin.mjs";
import { serializeError } from "../compiler/execution/diagnostics.mjs";
const [inputPath, outputPrefix] = process.argv.slice(2);
if (!inputPath || !outputPrefix)
  throw Error("usage: collect-semantic-candidate.mjs INPUT.json REPORT_PREFIX");
if (!process.env.AIRI_COMMAND_INPUT_SNAPSHOT) {
  const { runFrozenIndex } = await import("../compiler/semantic-index.mjs");
  const result = await runFrozenIndex([], { candidate: { input: inputPath, outputPrefix } });
  process.exitCode = result.code;
} else {
  const root = process.cwd(),
    inputBytes = await readFile(inputPath),
    input = JSON.parse(inputBytes);
  if (!input.id || !input.project?.configuration) throw Error("explicit candidate project required");
  const output = path.resolve(outputPrefix);
  const outputOrigin = (await frozenCommandOrigin(root)) ?? root;
  if (!output.startsWith(path.join(outputOrigin, "reports") + path.sep))
    throw Error("candidate reports must be versioned reports");
  for (const phase of ["cold", "warm", "failure"]) {
    try {
      await access(output + "-" + phase + ".json");
      throw Error("immutable candidate report already exists");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const request = projectRequestKey(input.id, input.project);
  console.log(
    JSON.stringify({ phase: "candidate", project: input.id, request, inputDigest: digest(inputBytes) }),
  );
  try {
    const cold = await prebuildProject({
      root,
      cache: cachePath(root, "symbols"),
      id: input.id,
      project: input.project,
    });
    if (cold.request !== request) throw Error("candidate receipt request mismatch");
    await atomicWrite(output + "-cold.json", canonical(cold));
    const warm = await prebuildProject({
      root,
      cache: cachePath(root, "symbols"),
      id: input.id,
      project: input.project,
    });
    if (!warm.reused || warm.index !== cold.index)
      throw Error("identical candidate did not reuse a complete receipt");
    await atomicWrite(output + "-warm.json", canonical(warm));
    console.log(
      JSON.stringify({
        project: input.id,
        index: cold.index,
        coverage: cold.coverage,
        cold: cold.timings,
        warm: warm.timings,
        cache: warm.cache,
        published: false,
      }),
    );
  } catch (error) {
    await atomicWrite(
      output + "-failure.json",
      canonical({
        inputDigest: digest(inputBytes),
        project: input.id,
        request,
        error: error.message,
        stack: error.stack,
        serializedError: serializeError(error),
        readerFailure: error.readerFailure ?? null,
        lspFailure: error.lspFailure ?? null,
        semanticExecutionMetrics: error.semanticExecutionMetrics ?? null,
        semanticBudget: error.semanticBudget ?? null,
        indexWaitFailure: error.indexWaitFailure ?? null,
        cause: error.cause?.message ?? null,
        variantDifference: error.variantDifference ?? null,
        compilationFailure: error.compilationFailure ?? null,
        compilationDifference: error.compilationDifference ?? null,
      }),
    );
    console.error(error.message.slice(0, 2000));
    process.exitCode = 1;
  }
}
