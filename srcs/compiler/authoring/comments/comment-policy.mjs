import { commentsEnabled, sourcesEnabled } from "../../document/title/collection-checks.mjs";
import { authoredAuditKey } from "../document-quality.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { commentReviewIdentity, validCommentGate } from "./comment-gate-contract.mjs";
export { commentReviewIdentity, validCommentGate } from "./comment-gate-contract.mjs";

/** Output hashes alone do not prove that a committed generation passed the
 * authored-code gate. Keep provenance per collection and intro: partial builds
 * may retain pages compiled under a different policy. */
export function assertCommittedCommentPolicy(
  receipt,
  { collections = Object.keys(receipt?.collections ?? {}), portal = true } = {},
) {
  const expected = commentReviewIdentity();
  const strict = (policy) =>
    policy?.version === expected.version &&
    policy?.sourcePolicy === expected.sourcePolicy &&
    policy?.mode === "strict";
  const pending = [];
  const exactQuality = (quality, inputDigest, sourceChecks = true) => {
    const summary = quality?.summary;
    return (
      /^[a-f0-9]{64}$/u.test(inputDigest ?? "") &&
      quality?.version === 1 &&
      quality.inputDigest === inputDigest &&
      typeof quality.algorithm === "string" &&
      quality.algorithm.length > 0 &&
      quality.authorKey === authoredAuditKey(quality.algorithm, inputDigest) &&
      summary?.qualityAudit === "completed" &&
      summary.status === "mechanical-pass" &&
      validCommentGate(summary) &&
      (!sourceChecks || summary.sourceProofUnverified.length === 0) &&
      quality.key ===
        keyOf(
          "document-quality/1",
          inputDigest,
          quality.algorithm,
          quality.authorKey,
          quality.sourceKey,
          quality.sourceVerification ?? null,
          summary,
        )
    );
  };
  const unresolved = (diagnostics) => (diagnostics ?? []).some((item) => item.reason !== "orphan-reference");
  const verifiedSource = (status) =>
    status?.state === "verified" && Array.isArray(status.diagnostics) && !unresolved(status.diagnostics);
  for (const name of collections) {
    const collection = receipt?.collections?.[name];
    const config = receipt?.publication?.collections?.[name];
    const comments = commentsEnabled(config),
      sources = sourcesEnabled(config);
    if (!strict(collection?.commentPolicy) || !collection?.docs) {
      pending.push(name);
      continue;
    }
    for (const [id, document] of Object.entries(collection.docs))
      if (
        (comments && !exactQuality(document.quality, document.sourceHash, sources)) ||
        (sources && !verifiedSource(document.sourceStatus))
      )
        pending.push(name + "/" + id);
    for (const source of collection.gates?.sources ?? [])
      if (sources && unresolved(source.diagnostics)) pending.push(name + "/" + source.document + " (source)");
  }
  // The generated collection portal has no authored prose of its own. Only
  // its optional intro owns an authored-code proof. Use the captured policy
  // and retained ownership together so a partial build cannot hide an old
  // intro merely by removing it from the current configuration.
  const portalConfig = receipt?.publication?.config?.site?.portal;
  const introRetired =
    portalConfig &&
    !portalConfig.intro &&
    !receipt?.root?.producerOutputs?.intro &&
    !receipt?.root?.introInput &&
    !receipt?.root?.introSourceHash &&
    !receipt?.root?.outputs?.["intro.html"];
  if (
    portal &&
    !introRetired &&
    (!strict(receipt?.root?.commentPolicy) ||
      !exactQuality(receipt?.root?.quality, receipt?.root?.introSourceHash) ||
      !verifiedSource(receipt?.root?.introSourceStatus))
  )
    pending.push("portal intro");
  if (pending.length)
    throw Error(
      "committed outputs lack current formal comment verification: " +
        pending.join(", ") +
        "; run a full formal build",
    );
}
