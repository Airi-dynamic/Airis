/** Phased semantic delivery checks layered on the existing publication lease.
 * No cache admission, source edits, language server or uploader lives here.
 * Passing this finite batch is NOT full-language or full-UI certification. */
import { isSiteInlineAppOutput } from "../../../src/shared/wire/inline-app-path.mjs";
import path from "node:path";
import { unsampledRelationStatus } from "../../navigation/navigation-probe-status.mjs";
import { readFile, realpath } from "node:fs/promises";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { composeOutputManifests } from "../../output/output-manifest.mjs";
import { validateReleaseShape, preReleaseHTML } from "../release-manifest.mjs";
import { validateReleaseDomains } from "./release-semantic-domains.mjs";
import { authenticateReleaseDomains } from "./release-domain-proof-loader.mjs";
import { releaseSampleBoundary } from "../release-migration-coverage.mjs";
import { READER_LANGUAGES, isSemanticExamplePage } from "../../symbols/acceptance/symbols-acceptance.mjs";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { assertNoImplicitDocumentPublication } from "../../document/document-build-scope.mjs";
import { validateDocumentReleaseResources } from "../../document/page/document-release-resources.mjs";

const runFile = promisify(execFile);

const sha = (x) => typeof x === "string" && /^[a-f0-9]{64}$/u.test(x);
const fail = (message) => {
  throw Error("semantic publication: " + message);
};
const same = (a, b) => keyOf(a) === keyOf(b);
const sampleKey = (row) =>
  keyOf(
    row.page,
    row.artifact,
    row.project,
    row.file,
    row.index?.hash ?? row.index,
    row.variant ?? "default",
  );
const contextKey = (row) => keyOf(row.project, row.language, row.variant ?? "default");
const releaseKey = (manifest) => ({
  identity: manifest.identity,
  artifact: manifest.artifact,
  snapshot: manifest.inputs.snapshot,
});
function releaseProof(proof, manifest) {
  if (!same(proof?.release, releaseKey(manifest)))
    fail("evidence belongs to a different artifact generation");
  if (proof.failures?.length || proof.errors?.length) fail("browser/static evidence contains failures");
}
function exactSample(actual, expected) {
  if (!expected || sampleKey(actual) !== sampleKey(expected) || actual.sourceHash !== expected.fileSourceHash)
    fail("browser sample differs from its audited source/context");
}

/** Pure contract used by publication and adversarial tests. Every required
 * sample is derived from the complete static report, not chosen by the caller. */
export function validateSemanticBatch({
  receipt,
  manifest,
  evidence,
  staticReport,
  domains,
  markup,
  pageBrowsers,
  navigationBrowsers,
  sourceMenus,
}) {
  if (evidence?.documentBatch) {
    validateDocumentReleaseResources(
      receipt.documentScope,
      evidence.documentBatch,
      receipt.publication?.config?.site,
    );
    if (
      !same(receipt.publication?.documentBatch, evidence.documentBatch) ||
      !same(receipt.documentScope, manifest?.build?.receipt?.documentScope)
    )
      fail("document batch differs from committed scope or metadata");
  } else {
    assertNoImplicitDocumentPublication(receipt);
    assertNoImplicitDocumentPublication(manifest?.build?.receipt);
  }
  validateReleaseShape(manifest);
  const requiredExamples = evidence?.requiredExampleContexts ?? [];
  if (
    evidence?.schema !== "SemanticPublicationBatch/1" ||
    evidence.target !== "pre" ||
    !Array.isArray(evidence.requiredContexts) ||
    !Array.isArray(requiredExamples) ||
    !(evidence.requiredContexts.length + requiredExamples.length) ||
    (!evidence.requiredContexts.length && evidence.coverageClass !== "example-only") ||
    new Set(evidence.requiredContexts.map(contextKey)).size !== evidence.requiredContexts.length ||
    new Set(requiredExamples.map(contextKey)).size !== requiredExamples.length
  )
    fail("an explicit nonempty project/language/context batch is required");
  if (!sha(receipt.generation) || manifest.build.receipt.generation !== receipt.generation)
    fail("committed build changed after browser acceptance");
  if (
    manifest.build.receipt.abi !== "command-build/1" ||
    manifest.build.receipt.compilerExit !== 0 ||
    manifest.build.receipt.semanticAdmission !== "locked" ||
    manifest.build.receipt.snapshot !== manifest.inputs.snapshot
  )
    fail("semantic batch requires a successful locked-input build");
  const outputs = composeOutputManifests(
    receipt.root?.outputs ?? {},
    ...Object.values(receipt.collections ?? {}).map((x) => x.outputs),
  );
  if (
    !same(Object.keys(outputs).sort(), Object.keys(manifest.objects).sort()) ||
    Object.entries(outputs).some(([name, hash]) => manifest.objects[name].sourceHash !== hash)
  )
    fail("accepted output inventory differs from committed upload inventory");
  if (!same(Object.keys(receipt.collections ?? {}).sort(), [...manifest.collections].sort()))
    fail("accepted collection inventory changed");
  releaseProof(staticReport, manifest);
  if (
    staticReport.kind !== "emitted-static-symbol-acceptance" ||
    !Array.isArray(staticReport.failures) ||
    staticReport.failures.length ||
    staticReport.totals?.failures !== 0 ||
    ![
      "requires-browser-acceptance",
      "requires-browser-acceptance-with-migration-boundaries",
      "requires-browser-acceptance-with-exceptions",
    ].includes(staticReport.status) ||
    staticReport.sourceAdmission?.status !== "passed" ||
    !Array.isArray(staticReport.pages) ||
    !Array.isArray(staticReport.samples) ||
    !Array.isArray(staticReport.deliveries)
  )
    fail("exact emitted static/source admission is missing or failed");
  if (staticReport.inputs?.snapshot !== manifest.inputs.snapshot)
    fail("static audit used different compiler inputs");
  const deliveredHashes = new Set(Object.values(manifest.objects).map((x) => x.hash));
  if (
    staticReport.deliveries.some((row) => row.lockMatches !== true || !deliveredHashes.has(row.index?.hash))
  )
    fail("unaccepted or missing semantic root in delivery");
  validateReleaseDomains(manifest, staticReport, domains);
  releaseProof(markup, manifest);
  if (
    markup.schema !== "ReleaseFrontendMarkup/1" ||
    markup.status !== "passed" ||
    !Array.isArray(markup.pages)
  )
    fail("static frontend evidence is missing");
  const pages = new Set(staticReport.pages.map((row) => row.page));
  if (evidence.coverageClass === "example-only" && [...pages].some((page) => !isSemanticExamplePage(page)))
    fail("an example-only batch cannot replace a production document");
  if (
    evidence.documentBatch &&
    !same(
      [...pages].sort(),
      evidence.documentBatch.documents.map((name) => name.replace(/\.md$/u, ".html")).sort(),
    )
  )
    fail("document batch contains missing or additional HTML pages");
  if (
    !pages.size ||
    pages.size !== staticReport.pages.length ||
    !same([...pages].sort(), markup.pages.map((x) => x.page).sort())
  )
    fail("frontend/static page inventories differ");
  for (const row of markup.pages)
    if (row.status !== "passed" || row.hash !== manifest.objects[row.page]?.hash)
      fail("frontend HTML differs from accepted bytes");
  const pageSeen = new Set();
  for (const proof of pageBrowsers) {
    releaseProof(proof, manifest);
    if (
      proof.schema !== "ReleasePageBrowser/1" ||
      !["passed-component", "partial-audit"].includes(proof.status)
    )
      fail("invalid page-browser component evidence");
    for (const row of proof.pages ?? []) {
      const declared = markup.pages.find((page) => page.page === row.page)?.foldControls;
      const noFold =
        Array.isArray(declared) &&
        declared.length === 0 &&
        row.input?.foldControls === 0 &&
        row.fold?.status === "not-applicable" &&
        row.fold.reason === "sealed document declares no section fold controls";
      if (
        !pages.has(row.page) ||
        pageSeen.has(row.page) ||
        row.status !== "passed" ||
        row.errors?.length ||
        row.input?.htmlSha256 !== manifest.objects[row.page]?.hash ||
        (!noFold && row.fold?.restored !== true) ||
        !["markup", "overflow", "anchors"].every((name) =>
          row.checks?.some((x) => x.name === name && x.status === "passed"),
        )
      )
        fail("missing, duplicate or unsuccessful production page check");
      pageSeen.add(row.page);
    }
  }
  if (pageSeen.size !== pages.size) fail("production page browser coverage is incomplete");
  const samples = staticReport.samples.filter(
    (row) => READER_LANGUAGES.includes(row.language) || releaseSampleBoundary(staticReport, row),
  );
  const expected = new Map(samples.map((row) => [sampleKey(row), row]));
  if (expected.size !== samples.length) fail("ambiguous static browser samples");
  const seen = new Set(),
    contexts = new Set(),
    exampleContexts = new Set(),
    unsampled = [];
  for (const proof of navigationBrowsers) {
    releaseProof(proof, manifest);
    if (
      proof.kind !== "static-semantic-real-mouse-browser" ||
      proof.passed !== true ||
      !proof.productionDocument ||
      proof.controlledTokenReadinessDiagnostic ||
      !Array.isArray(proof.results) ||
      proof.documentSha256 !== manifest.objects[proof.productionDocument]?.hash
    )
      fail("staged, primed or failed navigation probe cannot admit production");
    const row = {
      page: proof.productionDocument,
      artifact: proof.candidate?.segment?.artifact,
      project: proof.project,
      file: proof.sourceFile,
      index: proof.index,
      variant: proof.variant ?? "default",
    };
    const key = sampleKey(row),
      sample = expected.get(key);
    if (!sample || seen.has(key) || releaseSampleBoundary(staticReport, sample))
      fail("navigation sample was not required or is duplicated");
    const resources = proof.frozenProduction?.resources;
    if (
      proof.frozenProduction?.htmlSha256 !== proof.documentSha256 ||
      !resources?.length ||
      resources.some((x) => manifest.objects[x.file]?.hash !== x.sha256)
    )
      fail("browser resources differ from publication");
    const operations = new Map(proof.results.map((x) => [x.id, x]));
    const names = [
      "goto",
      "definitions",
      "declarations",
      "typeDefinitions",
      "implementations",
      "references",
      "source",
    ];
    if (
      operations.size !== names.length ||
      !names.every((name) => operations.has(name)) ||
      proof.results.some(
        (x) =>
          !(
            x.status === "passed-real-mouse-target" ||
            (typeof x.status === "string" && x.status === unsampledRelationStatus(x.queryStates))
          ) || x.errors?.length,
      ) ||
      !["goto", "source"].every((name) => operations.get(name).status === "passed-real-mouse-target")
    )
      fail("navigation/copy/source component evidence is incomplete");
    for (const item of proof.results) {
      if (item.status !== "passed-real-mouse-target") {
        unsampled.push({ ...row, operation: item.id, status: item.status, queryStates: item.queryStates });
        continue;
      }
      if (
        !(item.tokenPixels?.coloredPixels > 0) ||
        item.nativeCopy?.passed !== true ||
        typeof item.nativeCopy.expected !== "string" ||
        item.nativeCopy.actual !== item.nativeCopy.expected
      )
        fail("navigation has no painted token or verified native copy");
    }
    seen.add(key);
    (isSemanticExamplePage(sample.page) ? exampleContexts : contexts).add(
      contextKey({ ...sample, variant: row.variant }),
    );
  }
  for (const proof of sourceMenus) {
    releaseProof(proof, manifest);
    if (proof.schema !== "ReleaseSourceMenuEvidence/1" || !["passed", "partial-audit"].includes(proof.status))
      fail("invalid source-only browser evidence");
    for (const row of proof.cases ?? []) {
      const key = sampleKey(row),
        sample = expected.get(key),
        boundary = sample && releaseSampleBoundary(staticReport, sample);
      exactSample(row, sample);
      if (
        !boundary ||
        seen.has(key) ||
        row.status !== "passed" ||
        row.interaction !== "real-mouse" ||
        row.errors?.length ||
        !(row.tokenPixels?.coloredPixels > 0) ||
        !["copy", "source", "history", "scroll", "cold-menu", boundary.check].every((name) =>
          row.checks?.some((x) => x.name === name && x.status === "passed"),
        )
      )
        fail("unverified migration/source-only menu");
      const check = row.checks.find((x) => x.name === boundary.check);
      if (
        check.semanticActionsAdvertised !== false ||
        (boundary.kind === "deferred" && (check.visible !== true || check.state !== "not-integrated"))
      )
        fail("unintegrated language was advertised as semantic support");
      seen.add(key);
    }
  }
  if (seen.size !== expected.size) fail("actual emitted browser samples remain untested");
  for (const required of evidence.requiredContexts)
    if (
      !required.project ||
      !READER_LANGUAGES.includes(required.language) ||
      !contexts.has(contextKey(required))
    )
      fail("required project/language/context has no production navigation evidence");
  for (const required of requiredExamples)
    if (
      !required.project ||
      !READER_LANGUAGES.includes(required.language) ||
      !exampleContexts.has(contextKey(required))
    )
      fail("required example context has no exact example navigation evidence");
  return {
    schema: "SemanticPublicationBatchResult/1",
    generation: receipt.generation,
    release: releaseKey(manifest),
    pages: pages.size,
    samples: seen.size,
    requiredContexts: evidence.requiredContexts,
    requiredExampleContexts: requiredExamples,
    coverageClass: evidence.coverageClass ?? "production",
    productionContexts: contexts.size,
    exampleContexts: exampleContexts.size,
    unsampled,
    migration: staticReport.migrationCoverage ?? null,
    complete: false,
    boundary:
      "Exact batch static domains and sampled real production interactions. Empty actions remain unsampled; not full lifecycle/responsive/offline or online completion.",
  };
}

export async function validateCommittedSemanticBatch(root, config, receipt, filename) {
  root = await realpath(root);
  const load = async (ref, hashRequired = true) => {
    const name = typeof ref === "string" ? ref : ref?.path;
    if (
      typeof name !== "string" ||
      path.isAbsolute(name) ||
      name.split("/").some((x) => !x || x === "." || x === "..") ||
      (hashRequired && !sha(ref?.sha256))
    )
      fail("invalid relative evidence reference");
    const absolute = await realpath(path.join(root, name));
    if (!absolute.startsWith(root + path.sep)) fail("evidence escaped the workspace");
    const bytes = await readFile(absolute);
    if (hashRequired && digest(bytes) !== ref.sha256) fail("evidence bytes changed: " + name);
    return JSON.parse(bytes);
  };
  const evidence = await load(filename, false),
    manifest = await load(evidence.manifest);
  validateReleaseShape(manifest);
  const manifestName = path.relative(root, manifest.inputs.manifest ?? "");
  const frozen = await load({ path: manifestName, sha256: manifest.inputs.manifestHash });
  if (
    frozen.abi !== "command-input-snapshot/1" ||
    frozen.origin !== root ||
    frozen.identity !== manifest.inputs.snapshot ||
    !Array.isArray(frozen.files)
  )
    fail("frozen input inventory differs from accepted build");
  const lockEntry = frozen.files.find((x) => x.name === "symbols.lock.json");
  if (!lockEntry) fail("frozen build has no explicit semantic lock");
  const lock = await load({
    path: path.posix.join(path.posix.dirname(manifestName), "symbols.lock.json"),
    sha256: lockEntry.hash,
  });
  const refs = ["staticReport", "domains", "markup"];
  const inputs = { receipt, manifest, evidence };
  for (const name of refs) inputs[name] = await load(evidence[name]);
  await authenticateReleaseDomains(manifest, inputs.staticReport, inputs.domains);
  for (const name of ["pageBrowsers", "navigationBrowsers", "sourceMenus"]) {
    if (!Array.isArray(evidence[name])) fail("missing explicit browser evidence list: " + name);
    inputs[name] = await Promise.all(evidence[name].map((ref) => load(ref)));
  }
  if (
    manifest.origin !== root ||
    manifest.build?.receipt?.output !== path.resolve(root, config.site.distRoot)
  )
    fail("manifest does not describe this output root");
  const result = validateSemanticBatch(inputs);
  for (const row of inputs.staticReport.deliveries) {
    const accepted = lock.projects?.[row.project]?.index,
      derived = row.lockedDerivation;
    if (
      !sha(accepted) ||
      (row.index.hash !== accepted &&
        !(
          derived?.verified === true &&
          derived.reason === "display-only-refresh" &&
          derived.accepted === accepted &&
          derived.actual === row.index.hash &&
          derived.expected === row.index.hash
        ))
    )
      fail("delivered root is not explicitly accepted by this frozen lock");
  }
  // Authenticate PRE derivations from committed CAS, independently of the
  // optional writable export. Accepted ownership was checked above; transport
  // authenticates the remaining changed objects when reading their bytes.
  const scoped = path.join(
    root,
    config.site.buildCacheDir,
    "compiler",
    digest(path.resolve(root, config.site.distRoot)).slice(0, 16),
  );
  const artifactRoot = receipt.artifactRoot ?? scoped;
  if (![scoped, path.join(path.dirname(scoped), "shared")].includes(artifactRoot))
    fail("invalid artifact root");
  const transformed = new Map();
  for (const [name, object] of Object.entries(manifest.objects)) {
    if (name.endsWith(".html") && !isSiteInlineAppOutput(name)) {
      if (!transformed.has(object.sourceHash)) {
        const blob = path.join(artifactRoot, "blobs", object.sourceHash.slice(0, 2), object.sourceHash);
        if ((await realpath(blob)) !== blob) fail("redirected accepted source object");
        const bytes = await readFile(blob);
        if (digest(bytes) !== object.sourceHash) fail("corrupt accepted source object");
        transformed.set(object.sourceHash, digest(preReleaseHTML(bytes, manifest.delivery.bucket)));
      }
      if (transformed.get(object.sourceHash) !== object.hash)
        fail("PRE HTML transform differs from browser evidence");
    } else if (object.hash !== object.sourceHash) fail("unexplained non-HTML publication transformation");
  }
  // A sealed artifact inventory is not yet an upload inventory: private build
  // metadata, unpublished collections and CLI derivations have distinct roles.
  const plan = await load(evidence.uploadPlan);
  if (
    plan.manifest !== path.join(root, evidence.manifest.path) ||
    plan.manifestSha256 !== evidence.manifest.sha256 ||
    plan.release !== manifest.identity ||
    plan.generation !== receipt.generation ||
    plan.target !== "pre"
  )
    fail("upload plan describes different accepted artifacts");
  await runFile(
    "python3",
    [
      fileURLToPath(new URL("../../../ops/publication_upload_plan.py", import.meta.url)),
      "--check",
      path.join(root, evidence.uploadPlan.path),
      "--sha256",
      evidence.uploadPlan.sha256,
    ],
    { cwd: root, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, timeout: 120000, maxBuffer: 1048576 },
  );
  return {
    ...result,
    transport: {
      path: evidence.uploadPlan.path,
      sha256: evidence.uploadPlan.sha256,
      objects: plan.objects.length,
      namespace: "pre/",
      cleanup: false,
    },
  };
}
