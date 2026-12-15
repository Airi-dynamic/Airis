/** Read-only admission from committed ownership, independent of static export.
 * Actual source bytes are authenticated by CAS transfer, once per changed row. */
import path from "node:path";
import { realpath, readFile } from "node:fs/promises";
import { digest, canonical } from "../../storage/store.mjs";
import { readReceipt } from "../../output/transaction.mjs";
import { composeOutputManifests } from "../../output/output-manifest.mjs";
import { assertCommittedCommentPolicy } from "../../authoring/comments/comment-policy.mjs";
import { assertNoImplicitDocumentPublication } from "../../document/document-build-scope.mjs";
import { validateDocumentReleaseResources } from "../../document/page/document-release-resources.mjs";
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const absent = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};

export function validatePublicationOwnership(receipt) {
  composeOutputManifests(
    receipt.root.outputs,
    ...Object.values(receipt.collections).map((value) => value.outputs),
  );
}

export function committedContextCoverageAllowed(receipt, { preview = false } = {}) {
  const owners = [receipt.root, ...Object.values(receipt.collections ?? {})];
  return owners.every((owner) => {
    const bypass = owner?.contextCoverageBypass;
    return !bypass || (preview && bypass === "pre");
  });
}

export function validatePublicationTarget(target) {
  if (
    !["configured", "loopback", "website"].includes(target?.kind) ||
    !Array.isArray(target.args) ||
    target.args.some((arg) => typeof arg !== "string")
  )
    throw Error("invalid publication request");
  if (target.kind === "website" && target.args.includes("--pre")) throw Error("PRE 产物不能发布到独立网站");
}

export function isPrePublicationTarget(target) {
  return ["configured", "loopback"].includes(target?.kind) && target.args.includes("--pre");
}

export function assertPublicationDestination(publication, { preview = false } = {}) {
  for (const [id, config] of [
    ...Object.entries(publication?.collections ?? {}),
    ["本次构建", publication ?? {}],
  ]) {
    if (config.deliveryLimit === "local") throw Error(`${id} 使用了仅限本地调试的编译选项，不能发布`);
    if (!preview && (config.deliveryLimit || config.preOnlyDocuments?.length)) {
      const pages = config.preOnlyDocuments?.join(", ");
      throw Error(`使用显式例外的构建只允许发往 PRE：${id}${pages ? "/" + pages : ""}`);
    }
  }
}

export function assertCommittedContextCoverage(receipt, options) {
  assertPublicationDestination(receipt.publication, options);
  if (!committedContextCoverageAllowed(receipt, options))
    throw Error("发布需要通过 Context 覆盖检查；仅 PRE 可使用 --pre-allow-missing-context 产物");
}

export async function validatePublication(
  root,
  config,
  { documentBatch = false, preview = false, deferOwnership = false } = {},
) {
  const output = path.resolve(root, config.site.distRoot);
  if (documentBatch && ((await realpath(output).catch(absent)) ?? output) !== output)
    throw Error("document publication output must not use symbolic links");
  const directory = path.join(root, config.site.buildCacheDir, "compiler", digest(output).slice(0, 16));
  const stateFile = path.join(directory, "state.json"),
    receipt = await readReceipt(stateFile, { ownershipOnly: "publication" });
  if (!receipt) throw Error("no committed build to publish; run make build");
  if (
    receipt.version !== 1 ||
    receipt.abi !== "document-compiler/3" ||
    !hex(receipt.generation) ||
    typeof receipt.transaction !== "string" ||
    !/^[a-f0-9-]{36}$/u.test(receipt.transaction) ||
    !record(receipt.root?.outputs) ||
    !record(receipt.collections) ||
    Object.values(receipt.collections).some((value) => !record(value) || !record(value.outputs))
  )
    throw Error("invalid committed publication receipt");
  assertCommittedContextCoverage(receipt, { preview });
  if ((await realpath(stateFile)) !== stateFile) throw Error("redirected publication receipt");
  const journal = await readFile(stateFile + ".journal", "utf8").catch(absent);
  if (journal) {
    const pending = JSON.parse(journal);
    if (pending.transaction !== receipt.transaction || pending.generation !== receipt.generation)
      throw Error("publication output transaction is not committed");
  }
  const artifact = receipt.artifactRoot ?? directory;
  if (
    ![directory, path.join(path.dirname(directory), "shared")].includes(artifact) ||
    ((await realpath(artifact).catch(absent)) ?? artifact) !== artifact
  )
    throw Error("invalid publication artifact root");
  const inputs = receipt.commandInputs;
  if (
    !inputs ||
    inputs.origin !== root ||
    inputs.output !== output ||
    !hex(inputs.snapshot) ||
    typeof inputs.manifest !== "string" ||
    !path.isAbsolute(inputs.manifest) ||
    path.resolve(inputs.manifest) !== inputs.manifest ||
    path.basename(inputs.manifest) !== "command-inputs.json" ||
    !inputs.manifest.startsWith(path.join(root, ".cache/command-inputs") + path.sep) ||
    (receipt.outputRoot ?? inputs.output) !== output ||
    receipt.root.outputs[".input-retention.json"] !== digest(canonical(inputs))
  )
    throw Error("committed frozen source identity differs from publication receipt");
  if (
    receipt.publication?.version !== 1 ||
    !record(receipt.publication.collections) ||
    !record(receipt.publication.config) ||
    receipt.root.outputs[".publication.json"] !== digest(canonical(receipt.publication))
  )
    throw Error("committed publication policy differs from its owned control artifact");
  // Validates content addresses, safe names and conflicting ownership directly
  // from authenticated receipt parts. No tree discovery or dist stat/read pass.
  // The ordinary transport expands and classifies its exact selected public
  // closure before handoff. Avoid a duplicate global expansion in this parent.
  if (!deferOwnership) validatePublicationOwnership(receipt);
  if (documentBatch)
    validateDocumentReleaseResources(receipt.documentScope, receipt.publication.documentBatch, config.site);
  else assertNoImplicitDocumentPublication(receipt);
  if (!preview) assertCommittedCommentPolicy(receipt);
  return receipt;
}
