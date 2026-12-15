/** Capture one explicitly selected context from an unchanged full candidate.
 * Reuses the same provider cache as full builds. It cannot issue a release root
 * or a project acceptance receipt, and never drops other providers from inputs. */
import path from "node:path";
import { readFile, access } from "node:fs/promises";
import { cachePath } from "../compiler/storage/cache/cache-layout.mjs";
import { captureGitSnapshot, materializeSnapshot } from "../compiler/symbols/symbols-snapshot.mjs";
import { runNativeProvider } from "../compiler/symbols/providers/symbols-native.mjs";
import {
  cachedNativeProvider,
  providerCaptureIdentity,
} from "../compiler/symbols/providers/symbols-provider-cache.mjs";
import { selectSemanticContext } from "../compiler/symbols/semantic-context-selection.mjs";
import { projectRequestKey } from "../compiler/symbols/symbols-contract.mjs";
import { withSemanticLease } from "../compiler/storage/cache/disk-lifecycle.mjs";
import { projectSettings as projectConfig } from "./config/project-settings.mjs";
import { atomicWrite, canonical, digest } from "../compiler/storage/store.mjs";
import { frozenCommandOrigin } from "../compiler/command/inputs/command-input-origin.mjs";
import { serializeError } from "../compiler/execution/diagnostics.mjs";
const [inputPath, prefix, selector, ...extra] = process.argv.slice(2);
if (!inputPath || !prefix || !selector || extra.length)
  throw Error("usage: collect-semantic-context.mjs INPUT PREFIX providers:N[:variant]");
if (!process.env.AIRI_COMMAND_INPUT_SNAPSHOT) {
  const { runFrozenIndex } = await import("../compiler/semantic-index.mjs");
  const result = await runFrozenIndex([], {
    candidate: { input: inputPath, outputPrefix: prefix, context: selector },
  });
  process.exitCode = result.code;
} else {
  const root = process.cwd(),
    origin = (await frozenCommandOrigin(root)) ?? root,
    output = path.resolve(prefix);
  if (!output.startsWith(path.join(origin, "reports") + path.sep))
    throw Error("context report must remain under origin reports");
  for (const suffix of ["-context.json", "-failure.json"])
    try {
      await access(output + suffix);
      throw Error("immutable context report exists");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  const inputBytes = await readFile(inputPath),
    input = JSON.parse(inputBytes),
    context = selectSemanticContext(input.project.configuration, selector);
  const cache = cachePath(root, "symbols"),
    started = performance.now(),
    request = projectRequestKey(input.id, input.project);
  let coldCollects = 0,
    warmCollects = 0;
  try {
    const snapshot = await captureGitSnapshot({ root, cache, id: input.id, project: input.project });
    const identity = await providerCaptureIdentity(snapshot, context.provider);
    const result = await withSemanticLease(
      cache,
      request,
      async () => {
        const coldStarted = performance.now();
        const cold = await cachedNativeProvider(cache, snapshot, context.provider, async () => {
          coldCollects++;
          return runNativeProvider(await materializeSnapshot(snapshot, cache), snapshot, context.provider);
        });
        const coldMs = performance.now() - coldStarted,
          warmStarted = performance.now();
        const warm = await cachedNativeProvider(cache, snapshot, context.provider, async () => {
          warmCollects++;
          throw Error("identical provider context failed complete-capture reuse");
        });
        const warmMs = performance.now() - warmStarted;
        if (cold.backend !== warm.backend || warmCollects) throw Error("provider capture replay mismatch");
        return {
          coldMs,
          warmMs,
          compiled: cold.compiled,
          closure: cold.closure,
          capabilities: cold.capabilities,
          omitted: cold.omitted,
        };
      },
      { implementation: identity.implementation, diskAdmission: { ...projectConfig.site.disk, root } },
    );
    const report = {
      schema: "SemanticContextCapture/1",
      input: { path: inputPath, sha256: digest(inputBytes) },
      project: input.id,
      request,
      snapshot: snapshot.digest,
      selector,
      providerIdentity: identity.identity,
      ...result,
      coldCollects,
      warmCollects,
      warmLanguageServerStarts: 0,
      warmSemanticRpc: 0,
      elapsedMs: performance.now() - started,
      accepted: false,
      published: false,
      releaseRoot: null,
      boundary:
        "One context captured and reused through the production provider cache. This is not complete-project coverage, static delivery, browser acceptance or a publishable index root.",
    };
    await atomicWrite(output + "-context.json", canonical(report));
    console.log(
      JSON.stringify({
        output: output + "-context.json",
        providerIdentity: identity.identity,
        coldCollects,
        warmCollects,
        accepted: false,
      }),
    );
  } catch (error) {
    await atomicWrite(
      output + "-failure.json",
      canonical({
        schema: "SemanticContextFailure/1",
        inputDigest: digest(inputBytes),
        project: input.id,
        request,
        selector,
        error: error.message,
        stack: error.stack,
        serializedError: serializeError(error),
        lspFailure: error.lspFailure ?? null,
        readerFailure: error.readerFailure ?? null,
        compilationFailure: error.compilationFailure ?? null,
        semanticBudget: error.semanticBudget ?? null,
        elapsedMs: performance.now() - started,
        accepted: false,
        published: false,
      }),
    );
    console.error(error.stack);
    process.exitCode = 1;
  }
}
