/** Validate a display-only derivation with THIS build's frozen renderer, never
 * whichever presentation implementation happens to be live after the build. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { importClosure } from "../storage/dependencies/module-closure.mjs";
import { digest } from "../storage/content-identity.mjs";

const displayInputs = [
  "srcs/package-lock.json",
  "srcs/compiler/renderer/code/code-display-tokenize.mjs",
  "srcs/scripts/authoring/comments/code-artifact.mjs",
  "srcs/scripts/authoring/comments/code-annotations.mjs",
  "srcs/scripts/authoring/comments/code-comment-syntax.mjs",
  "srcs/scripts/authoring/comments/code-language-registry.mjs",
  "srcs/render/code/shiki-engine.mjs",
  "srcs/render/code/code-lexical.mjs",
];
export async function emittedDisplayRefresh(
  inputs,
  {
    extraInputs = displayInputs,
    entry = "srcs/compiler/navigation/recovery/navigation-display-refresh.mjs",
    worker = "srcs/compiler/renderer/code/code-display-worker.mjs",
    delivery = "srcs/compiler/navigation/inputs/navigation-source-delivery.mjs",
    safety = "srcs/compiler/navigation/inputs/navigation-source-safety.mjs",
    safetyPolicy = "srcs/compiler/source/verification/source-safety.mjs",
  } = {},
) {
  if (!inputs.snapshot || !inputs.manifest)
    throw Error("display derivation requires an emitted input snapshot");
  const manifest = JSON.parse(await readFile(inputs.manifest, "utf8"));
  if (manifest.identity !== inputs.snapshot || path.dirname(inputs.manifest) !== inputs.root)
    throw Error("display derivation input identity mismatch");
  const files = new Map(manifest.files.map((file) => [file.name, file]));
  const within = (file) => file.startsWith(inputs.root + path.sep);
  // The consumer also appends frozen bytes for cited files outside the
  // provider's sources; that step renders display windows too, so it is
  // authenticated and replayed from the same snapshot.
  const hasSafety = files.has(safety) && files.has(safetyPolicy);
  if (files.has("config/source-safety.json") && !hasSafety)
    throw Error("frozen data safety renderer is missing");
  const entries = [entry, worker, delivery, ...(hasSafety ? [safety, safetyPolicy] : [])].map((name) =>
    path.resolve(inputs.root, name),
  );
  if (!entries.every(within)) throw Error("display derivation entry escaped input snapshot");
  const closure = await importClosure(entries, { strict: true });
  for (const [file, bytes] of closure) {
    if (!within(file)) throw Error("display derivation dependency escaped input snapshot");
    const name = path.relative(inputs.root, file).split(path.sep).join("/"),
      expected = files.get(name);
    if (bytes ? !expected || digest(bytes) !== expected.hash : expected)
      throw Error("frozen display derivation input changed: " + name);
  }
  const names = new Set([
    ...extraInputs,
    ...manifest.files
      .filter((file) => file.name === "project.yaml" || file.name.startsWith("config/"))
      .map((file) => file.name),
  ]);
  for (const name of names) {
    const file = path.resolve(inputs.root, name),
      expected = files.get(name);
    if (!within(file) || !expected || digest(await readFile(file)) !== expected.hash)
      throw Error("frozen display derivation input changed: " + name);
  }
  const module = await import(pathToFileURL(entries[0]).href);
  const sources = await import(pathToFileURL(entries[2]).href);
  const safetyModule = hasSafety ? await import(pathToFileURL(entries[3]).href) : null;
  const policyModule = hasSafety ? await import(pathToFileURL(entries[4]).href) : null;
  if (typeof module.refreshNavigationDisplay !== "function")
    throw Error("frozen display refresh is unavailable");
  if (typeof sources.deliverFrozenSources !== "function")
    throw Error("frozen source delivery is unavailable");
  return {
    refresh: module.refreshNavigationDisplay,
    deliver: sources.deliverFrozenSources,
    ...(hasSafety
      ? {
          safety: (cache, index) =>
            safetyModule.projectNavigationSourceSafety(
              cache,
              index,
              policyModule.loadSourceSafety(inputs.root),
            ),
        }
      : {}),
    evidence: {
      snapshot: inputs.snapshot,
      renderer: entry,
      sha256: files.get(entry).hash,
      authenticatedModules: [...closure.values()].filter(Boolean).length,
      boundary:
        "Exact accepted-root presentation derivation under this emitted build's authenticated source inputs",
    },
  };
}
