import path from "node:path";
import {
  semanticSnapshotClosure,
  closureKey,
  highlightingKey,
  domainModelKeys,
  webLoweringKeys,
  documentFrontendLinkedRoots,
} from "../../storage/dependencies/algorithm-keys.mjs";
import { documentFrontendKeys } from "../syntax/document-frontend-key.mjs";
import { documentPageKey } from "../page/document-page-key.mjs";
import { documentModelConfig, documentPageConfig } from "../../content/content-cache-config.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";
import { sourceProductKeys } from "../../source/composition/source-product-keys.mjs";
import { keyOf } from "../../storage/content-identity.mjs";

export const DOCUMENT_COMPILER_ABI = "document-compiler/3";

/** Stage recipes belong to producers. Batch and portable hosts supply the
 * same captured code/configuration; browser assets and scheduling stay outside. */
export async function documentAlgorithmKeys(
  root,
  snapshot,
  { contentConfig, runtime = process.version, qualityIndependent = false },
) {
  const entry = (name) => path.join(root, "srcs/compiler", name);
  const lock = await snapshot.hash(path.join(root, "srcs/package-lock.json"));
  const frontEntries = [
    entry(qualityIndependent ? "document/document-core.mjs" : "document/document.mjs"),
    entry("article/units/document-unit-state.mjs"),
    entry("document/input/document-implementation-dependencies.mjs"),
  ];
  const front = await semanticSnapshotClosure(root, snapshot, frontEntries);
  // Bind the same optional producers for frontend evidence, immutable
  // regions and page reuse. A collection without symbol inputs never calls
  // these two modules. Authored line numbering stays in both closures.
  const linkedDocument = async (linkedRoots) => {
    const core = await semanticSnapshotClosure(root, snapshot, frontEntries, {
      linkedRoots: [...documentFrontendLinkedRoots(root), ...linkedRoots],
    });
    const region = await semanticSnapshotClosure(
      root,
      snapshot,
      [entry("article/regions/closed-region-producer.mjs")],
      { linkedRoots },
    );
    const page = await semanticSnapshotClosure(
      root,
      snapshot,
      [entry("document/page/document-page-driver.mjs")],
      { linkedRoots },
    );
    const [coreLock, regionLock, pageLock] = await Promise.all(
      [core, region, page].map((closure) => phasePackageKey(root, snapshot, closure, lock)),
    );
    return {
      frontCore: documentFrontendKeys({
        root,
        closure: core,
        abi: DOCUMENT_COMPILER_ABI + "/linked-dialects-1",
        contentConfig: documentModelConfig(contentConfig),
        projectedLock: coreLock,
        runtime,
      }).front,
      region: closureKey(root, region, regionLock, runtime),
      page: documentPageKey({
        root,
        closure: page,
        contentConfig: documentPageConfig(contentConfig),
        lock: pageLock,
        runtime,
      }),
    };
  };
  const linked = await linkedDocument([]);
  const withoutSymbols = await linkedDocument([
    entry("symbols/providers/symbols-remark.mjs"),
    entry("source/bindings/source-citations.mjs"),
  ]);
  const syntax = await semanticSnapshotClosure(root, snapshot, [
    entry("document/syntax/markdown-syntax.mjs"),
  ]);
  const analysis = await semanticSnapshotClosure(root, snapshot, [
    entry("semantic/blocks/semantic-block-analysis.mjs"),
  ]);
  const article = await semanticSnapshotClosure(
    root,
    snapshot,
    [
      "semantic/blocks/semantic-block-page.mjs",
      "semantic/article/semantic-article-stream.mjs",
      "article/blocks/block-page.mjs",
      "article/article-delivery-store.mjs",
    ].map(entry),
  );
  const payload = await semanticSnapshotClosure(root, snapshot, [entry("content/content-page-product.mjs")]);
  const code = await semanticSnapshotClosure(root, snapshot, [
    path.join(root, "srcs/render/code/rehype-reader-code.mjs"),
  ]);
  const prepared = await semanticSnapshotClosure(root, snapshot, [
    entry("semantic/blocks/semantic-block-analysis.mjs"),
    entry("semantic/blocks/semantic-block-palette.mjs"),
  ]);
  const [frontLock, codeLock, syntaxLock, analysisLock, preparedLock, articleLock, payloadLock] =
    await Promise.all(
      [front, code, syntax, analysis, prepared, article, payload].map((closure) =>
        phasePackageKey(root, snapshot, closure, lock),
      ),
    );
  const [domain, web] = await Promise.all([
    domainModelKeys(root, snapshot, runtime),
    webLoweringKeys(root, snapshot, runtime),
  ]);
  const frontend = documentFrontendKeys({
    root,
    closure: front,
    abi: DOCUMENT_COMPILER_ABI,
    contentConfig: documentModelConfig(contentConfig),
    projectedLock: frontLock,
    runtime,
  });
  return {
    article: closureKey(
      root,
      article,
      "semantic-article-delivery/1",
      articleLock,
      runtime,
      process.versions.v8,
      process.versions.zlib,
    ),
    analysis: closureKey(
      root,
      analysis,
      "semantic-web-analysis/1",
      analysisLock,
      runtime,
      process.versions.v8,
      process.versions.zlib,
    ),
    syntax: closureKey(root, syntax, "markdown-syntax/1", syntaxLock, runtime),
    ...(await sourceProductKeys(root, snapshot, { runtime, lock })),
    payload: closureKey(
      root,
      payload,
      "payload-directory/1",
      payloadLock,
      runtime,
      process.versions.v8,
      process.versions.zlib,
    ),
    // The complete fallback also owns non-imported dialect data, such as SVG
    // masters already captured by Web lowering's authoritative recipe.
    front: keyOf("document-complete-implementations/1", frontend.front, domain, web),
    ...linked,
    withoutSymbols,
    code: await highlightingKey(root, snapshot, codeLock, runtime),
    prepared: closureKey(
      root,
      prepared,
      "prepared-semantic-region/1",
      preparedLock,
      runtime,
      process.versions.v8,
    ),
    domain,
    web,
  };
}
