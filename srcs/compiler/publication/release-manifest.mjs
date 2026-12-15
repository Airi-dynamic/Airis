/** Optional frozen artifact snapshots for targeted diagnostics. These copies
 * are not certificates and never authorize or block ordinary publication. */
import { isSiteInlineAppOutput } from "../../src/shared/wire/inline-app-path.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, copyFile, readFile, lstat, realpath } from "node:fs/promises";
import { constants, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { digest, keyOf } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { readState } from "../output/transaction.mjs";
import { mergeOutputManifests } from "../output/output-manifest.mjs";
import { outputPath } from "../output/output-path.mjs";
import { cachePath } from "../storage/cache/cache-layout.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import {
  auditEmittedSymbols,
  emittedAcceptanceInputs,
} from "../symbols/acceptance/symbols-artifact-acceptance.mjs";
import { pinPendingCommandInputs } from "../command/inputs/command-pending-input-pins.mjs";
import { pinReleaseCommandInputs } from "../command/inputs/command-output-input-pins.mjs";
import { acquireCommandInputLock } from "../command/inputs/command-acquisition-lock.mjs";
import { maintainSources } from "../authoring/maintenance/source-maintenance.mjs";
import { loadProjectConfig, readYaml } from "../../scripts/config-runtime.mjs";
import { classifyReleaseMigration } from "./release-migration-coverage.mjs";

const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const receiptName = "release.json";
async function hashFile(file) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { hash: hash.digest("hex"), bytes };
}
async function regular(root, name) {
  const file = outputPath(root, name);
  if ((await realpath(file)) !== file || !(await lstat(file)).isFile())
    throw Error("release object is redirected or not regular: " + name);
  return file;
}
function artifactKey(objects) {
  return keyOf(
    "ReleaseArtifacts/1",
    Object.entries(objects).sort(([a], [b]) => a.localeCompare(b)),
  );
}
function coreOf(value) {
  return {
    schema: value.schema,
    target: value.target,
    origin: value.origin,
    build: value.build,
    inputs: value.inputs,
    delivery: value.delivery,
    collections: value.collections,
    artifact: value.artifact,
    objects: value.objects,
  };
}
export function preReleaseHTML(bytes, bucket) {
  if (typeof bucket !== "string" || !bucket || /[\\/"<>\s]/u.test(bucket))
    throw Error("invalid PRE bucket identity");
  const prefix = 'data-search-index-url="/' + bucket + "/";
  const text = bytes.toString("utf8");
  // This publication-only rewrite used to happen after browser acceptance in
  // the uploader. Derive it before sealing so tested and uploaded bytes agree.
  return Buffer.from(
    text
      .split(prefix)
      .map((part, index) => (index && !part.startsWith("pre/") ? "pre/" + part : part))
      .join(prefix),
  );
}
export function validateReleaseShape(value) {
  if (
    value?.schema !== "ReleaseManifest/1" ||
    value.target !== "pre" ||
    !path.isAbsolute(value.origin ?? "") ||
    !["sealed", "verified"].includes(value.phase) ||
    !sha(value.identity) ||
    !sha(value.artifact) ||
    !value.objects ||
    typeof value.objects !== "object" ||
    !Object.keys(value.objects).length ||
    !Array.isArray(value.collections) ||
    !value.collections.length ||
    new Set(value.collections).size !== value.collections.length ||
    value.delivery?.htmlTransform !== "pre-search-index/1" ||
    typeof value.delivery?.bucket !== "string" ||
    !sha(value.inputs?.snapshot) ||
    !sha(value.inputs?.manifestHash) ||
    !sha(value.build?.sha256) ||
    !sha(value.build?.receipt?.generation) ||
    digest(JSON.stringify(value.build.receipt)) !== value.build.sha256
  )
    throw Error("invalid PRE release manifest");
  for (const collection of value.collections) outputPath("/release", collection);
  for (const [name, object] of Object.entries(value.objects)) {
    outputPath("/release", name);
    if (
      !sha(object?.hash) ||
      !sha(object.sourceHash) ||
      !Number.isSafeInteger(object.bytes) ||
      object.bytes < 0
    )
      throw Error("invalid release object: " + name);
  }
  if (artifactKey(value.objects) !== value.artifact || keyOf(coreOf(value)) !== value.identity)
    throw Error("release manifest identity changed");
  return value;
}

/** Expected bytes come from the committed compiler receipt, not a directory
 * scan. A concurrent next build can never silently enter this release. */
export async function sealReleaseArtifacts({ root, dist, storage = path.join(root, ".cache/releases") }) {
  const started = performance.now();
  root = await realpath(root);
  dist = await realpath(dist);
  storage = path.resolve(storage);
  if (storage !== path.join(root, ".cache/releases"))
    throw Error("release storage must be the owned releases cache");
  const inputStorage = path.join(root, ".cache/command-inputs");
  const unlock = await acquireCommandInputLock(path.join(inputStorage, "command.lock"));
  let pending, build, inputs;
  try {
    build = JSON.parse(await readFile(path.join(dist, ".command-build.json"), "utf8"));
    inputs = await emittedAcceptanceInputs(root, dist, true);
    pending = await pinPendingCommandInputs({
      root,
      directory: inputStorage,
      capture: { identity: inputs.snapshot, manifestPath: inputs.manifest },
    });
  } finally {
    await unlock();
  }
  try {
    const manifestBytes = await readFile(inputs.manifest);
    const inputManifest = JSON.parse(manifestBytes),
      projectInput = inputManifest.files.find((file) => file.name === "project.yaml");
    const projectBytes = await readFile(path.join(inputs.root, "project.yaml"));
    if (!projectInput || digest(projectBytes) !== projectInput.hash)
      throw Error("release project configuration is not frozen");
    const bucket = readYaml(path.join(inputs.root, "project.yaml")).s3?.bucket;
    preReleaseHTML(Buffer.alloc(0), bucket);
    const state = await readState(cachePath(root, "compiler", digest(dist).slice(0, 16), "state.json"));
    if (!state || state.generation !== build.generation)
      throw Error("committed output generation differs from build receipt");
    const collections = Object.keys(state.collections ?? {}).sort();
    if (!collections.length) throw Error("release has no committed collections");
    const expected = mergeOutputManifests(
      state.root?.outputs ?? {},
      ...collections.map((name) => state.collections[name].outputs),
    );
    if (!Object.keys(expected).length) throw Error("release has no committed objects");
    await mkdir(storage, { recursive: true });
    if ((await realpath(storage)) !== storage) throw Error("release storage is redirected");
    const directory = await mkdtemp(path.join(storage, "pre-"));
    const artifactRoot = path.join(directory, "artifacts");
    await mkdir(artifactRoot);
    const objects = Object.create(null);
    // Bounded IO drains before any failure escapes. Never hardlink mutable dist.
    await mapBoundedIO(Object.entries(expected), 32, async ([name, hash]) => {
      const source = await regular(dist, name),
        target = outputPath(artifactRoot, name);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target, constants.COPYFILE_FICLONE);
      let proof = await hashFile(target);
      if (proof.hash !== hash) throw Error("release object differs from committed generation: " + name);
      if (name.endsWith(".html") && !isSiteInlineAppOutput(name)) {
        const before = await readFile(target),
          derived = preReleaseHTML(before, bucket);
        if (!derived.equals(before)) {
          await atomicWrite(target, derived);
          proof = { hash: digest(derived), bytes: derived.length };
        }
      }
      objects[name] = { ...proof, sourceHash: hash };
    });
    const value = {
      schema: "ReleaseManifest/1",
      target: "pre",
      origin: root,
      build: { receipt: build, sha256: digest(JSON.stringify(build)) },
      inputs: { snapshot: inputs.snapshot, manifest: inputs.manifest, manifestHash: digest(manifestBytes) },
      delivery: { bucket, htmlTransform: "pre-search-index/1" },
      collections,
      artifact: artifactKey(objects),
      objects,
    };
    value.identity = keyOf(coreOf(value));
    value.phase = "sealed";
    value.createdAt = new Date().toISOString();
    value.timings = { sealMs: performance.now() - started };
    validateReleaseShape(value);
    const filename = path.join(directory, receiptName);
    await atomicWrite(filename, JSON.stringify(value, null, 2) + "\n");
    await pinReleaseCommandInputs({ root, directory: inputStorage, release: directory, receipt: build });
    return { filename, directory, artifactRoot, manifest: value };
  } finally {
    await pending.release();
  }
}

export async function readRelease(filename, { verifyObjects = true } = {}) {
  filename = await realpath(filename);
  if (path.basename(filename) !== receiptName) throw Error("expected exact release.json");
  const manifest = validateReleaseShape(JSON.parse(await readFile(filename, "utf8")));
  const directory = path.dirname(filename),
    artifactRoot = path.join(directory, "artifacts");
  if (digest(await readFile(manifest.inputs.manifest)) !== manifest.inputs.manifestHash)
    throw Error("release input manifest changed");
  await emittedAcceptanceInputs(manifest.origin, artifactRoot, true, {
    output: manifest.build.receipt.output,
    bytes: JSON.stringify(manifest.build.receipt),
  });
  if (verifyObjects)
    await mapBoundedIO(Object.entries(manifest.objects), 32, async ([name, expected]) => {
      const actual = await hashFile(await regular(artifactRoot, name));
      if (actual.hash !== expected.hash || actual.bytes !== expected.bytes)
        throw Error("sealed release object changed: " + name);
    });
  return { filename, directory, artifactRoot, manifest };
}

export async function auditRelease(filename) {
  const started = performance.now();
  const release = await readRelease(filename),
    { manifest, artifactRoot, directory } = release;
  const verifiedAt = performance.now();
  let report = await auditEmittedSymbols({
    root: manifest.origin,
    dist: artifactRoot,
    collections: manifest.collections,
    requireSnapshot: true,
    sealedBuild: { output: manifest.build.receipt.output, bytes: JSON.stringify(manifest.build.receipt) },
  });
  const semanticAt = performance.now();
  const inputRoot = path.dirname(manifest.inputs.manifest),
    config = loadProjectConfig(inputRoot);
  const sources = [];
  for (const collection of manifest.collections) {
    // Audit exactly the emitted document inventory. Archived coverage folders
    // can be managed immutable links; traversing them is unrelated to release
    // admission and the historical source checker intentionally rejects links.
    const documents = [];
    for (const page of report.pages.filter((row) => row.page.startsWith(collection + "/"))) {
      try {
        documents.push({
          page: page.page,
          report: await maintainSources({
            root: inputRoot,
            scope: path.posix.join(config.site.srcRoot, page.page.replace(/\.html$/u, ".md")),
            write: false,
            frozenInputs: {
              manifest: manifest.inputs.manifest,
              sha256: manifest.inputs.manifestHash,
              identity: manifest.inputs.snapshot,
              origin: manifest.origin,
            },
          }),
        });
      } catch (error) {
        documents.push({ page: page.page, report: { publicationReady: false, error: error.message } });
      }
    }
    const result = {
      publicationReady: documents.length > 0 && documents.every((row) => row.report.publicationReady),
      documents,
    };
    sources.push({ collection, report: result });
    if (!result.publicationReady)
      report.failures.push({ collection, reason: "historical-source-review-required" });
  }
  report.sourceAdmission = {
    status: sources.every((row) => row.report.publicationReady) ? "passed" : "failed",
    collections: sources,
  };
  report.totals.failures = report.failures.length;
  if (report.failures.length) report.status = "failed";
  report = classifyReleaseMigration(report);
  report.release = {
    identity: manifest.identity,
    artifact: manifest.artifact,
    snapshot: manifest.inputs.snapshot,
  };
  report.releaseTimings = {
    objectVerificationMs: verifiedAt - started,
    staticSemanticMs: semanticAt - verifiedAt,
    historicalSourceMs: performance.now() - semanticAt,
    totalMs: performance.now() - started,
  };
  await atomicWrite(path.join(directory, "static-acceptance.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "prepare" && args.length === 1) {
    const result = await sealReleaseArtifacts({ root: process.cwd(), dist: args[0] });
    console.log(
      JSON.stringify({
        filename: result.filename,
        artifactRoot: result.artifactRoot,
        objects: Object.keys(result.manifest.objects).length,
      }),
    );
  } else if (command === "audit" && args.length === 1) {
    const report = await auditRelease(args[0]);
    console.log(JSON.stringify({ status: report.status, totals: report.totals }));
    if (report.failures.length) process.exitCode = 1;
  } else if (command === "verify" && args.length === 1) {
    const result = await readRelease(args[0]);
    console.log(JSON.stringify({ identity: result.manifest.identity, artifactRoot: result.artifactRoot }));
  } else
    throw Error(
      "usage: release-manifest.mjs prepare DIST | audit release.json | verify release.json (diagnostics only)",
    );
}
