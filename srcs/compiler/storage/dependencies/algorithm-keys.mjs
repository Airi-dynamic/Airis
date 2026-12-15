import path from "node:path";
import { dslGlyphNames } from "../../../src/shared/dsl/dsl-glyph-names.mjs";
import { importClosure } from "./module-closure.mjs";
import { semanticClosureOmissions } from "../../../scripts/semantic-closure-boundary.mjs";
import { digest, keyOf } from "../content-identity.mjs";
import { domainEntrypoints } from "../../document/domain/domain-entrypoints.mjs";
import { webEntrypoints } from "../../document/domain/web-entrypoints.mjs";
import { phasePackageKey } from "./phase-package-key.mjs";

/** Web output is cached separately from parsing. A renderer change must not
 * discard a validated model; a model result change naturally changes its input. */
export async function webLoweringKeys(root, snapshot, runtime = process.version) {
  const registryFile = path.join(root, "srcs/compiler/article/units/web-units.mjs"),
    registry = await snapshot.capture(registryFile, true),
    lock = await snapshot.capture(path.join(root, "srcs/package-lock.json"), true);
  const result = {};
  for (const [name, entry] of Object.entries(webEntrypoints)) {
    const closure = await semanticSnapshotClosure(root, snapshot, [
      path.join(root, "srcs/plugins", entry + ".mjs"),
      path.join(root, "srcs/compiler/document/domain/web-entrypoints.mjs"),
    ]);
    // SVG masters are data dependencies of the renderer, outside JS imports.
    if (closure.has(path.join(root, "srcs/plugins/dsl/presentation/dsl-glyphs.mjs"))) {
      for (const name of dslGlyphNames) {
        const file = path.join(root, "srcs/src/assets/dsl", name + ".svg");
        closure.set(file, await snapshot.capture(file, true));
      }
    }
    const packages = await phasePackageKey(
      root,
      snapshot,
      new Map([...closure, [registryFile, registry]]),
      lock.hash,
    );
    result["web." + name] = closureKey(root, closure, "web-unit/1", name, registry.hash, packages, runtime);
  }
  return Object.freeze(result);
}

/** All compiler consumers use the same per-generation input bytes. Missing
 * relative imports remain explicit null dependencies, just as in importClosure. */
export function snapshotClosure(snapshot, entries) {
  if (snapshot.dependencies)
    return snapshot.dependencies.closure(entries, { cached: snapshot.dependencies.phaseCached === true });
  return importClosure(entries, {
    strict: true,
    read: async (file) => (await snapshot.capture(file, true)).bytes,
  });
}
/** Semantic producers do not depend on observation implementation. Keep the
 * complete snapshotClosure above for runtime reuse and publication evidence. */
export function semanticSnapshotClosure(root, snapshot, entries, { linkedRoots = [] } = {}) {
  const omit = [...semanticClosureOmissions(root), ...linkedRoots];
  if (snapshot.dependencies)
    return snapshot.dependencies.closure(entries, {
      cached: snapshot.dependencies.phaseCached === true,
      omit,
    });
  return importClosure(entries, {
    strict: true,
    omit,
    read: async (file) => (await snapshot.capture(file, true)).bytes,
  });
}

/** The dispatchers remain ordinary source dependencies. Their selected parser
 * and lowerer imports are linked by the existing complete per-dialect recipes,
 * rather than making every document depend on every registered dialect. */
export function documentFrontendLinkedRoots(root) {
  return [...new Set([...Object.values(domainEntrypoints), ...Object.values(webEntrypoints)])].map((entry) =>
    path.join(root, "srcs/plugins", entry + ".mjs"),
  );
}
export const dependencyDigest = (value) => value?.hash ?? (value ? digest(value) : null);
export function closureKey(root, closure, ...parameters) {
  return keyOf(
    [...closure].map(([file, value]) => [path.relative(root, file), dependencyDigest(value)]),
    ...parameters,
  );
}

/** Publication includes the site compiler dependencies, without standalone
 * maintenance, benchmark or gallery tools in scripts/. */
export function publicationClosure(root, snapshot) {
  return snapshotClosure(snapshot, [
    ...[
      "build.mjs",
      "render-worker.mjs",
      "renderer/render-entry.tsx",
      "document/page/page-bindings-entry.tsx",
      "source-document-worker.mjs",
      "authoring/comments/authored-code-worker.mjs",
    ].map((name) => path.join(root, "srcs/compiler", name)),
  ]);
}
export async function highlightingKey(root, snapshot, lockHash, runtime = process.version) {
  const closure = await semanticSnapshotClosure(root, snapshot, [
    path.join(root, "srcs/render/code/rehype-reader-code.mjs"),
  ]);
  // Theme/grammar/regex implementation and the lockfile are semantic inputs.
  // Markdown/DSL transforms, images, navigation and resource budgets are not.
  return closureKey(root, closure, "reader-code/v2", lockHash, runtime);
}

/** Shared admission and registry wiring remain dependencies of every model;
 * parser transitive dependencies are specific to the selected dialect. */
export async function domainModelKeys(root, snapshot, runtime = process.version) {
  const registryFile = path.join(root, "srcs/compiler/document/domain/domain-adapters.mjs"),
    registry = await snapshot.capture(registryFile, true),
    lock = await snapshot.capture(path.join(root, "srcs/package-lock.json"), true);
  if (!lock.bytes) throw Error("domain models require a frozen dependency lock");
  const shared = await semanticSnapshotClosure(root, snapshot, [
    path.join(root, "srcs/compiler/document/domain/domain-extension.mjs"),
    path.join(root, "srcs/compiler/document/domain/domain-entrypoints.mjs"),
    path.join(root, "srcs/compiler/kernel/domain.ts"),
  ]);
  const result = {};
  for (const [name, entry] of Object.entries(domainEntrypoints)) {
    const local = await semanticSnapshotClosure(root, snapshot, [
      path.join(root, "srcs/plugins", entry + ".mjs"),
    ]);
    const closure = new Map([...shared, ...local].sort(([a], [b]) => a.localeCompare(b)));
    // A package's installed transitive recipe matters; adding an unrelated
    // root declaration does not. Include the registry's own bare imports
    // without importing every other dialect into this producer's closure.
    const packages = await phasePackageKey(
      root,
      snapshot,
      new Map([...closure, [registryFile, registry]]),
      lock.hash,
    );
    result["domain." + name] = closureKey(
      root,
      closure,
      "domain-model/2",
      name,
      registry.hash,
      packages,
      runtime,
    );
  }
  return Object.freeze(result);
}
