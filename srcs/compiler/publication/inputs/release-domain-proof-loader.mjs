import path from "node:path";

import { fileURLToPath } from "node:url";
import { ProofMemo } from "../../storage/proofs/proof-memo.mjs";
import { domainAttestation } from "../../document/domain/domain-proof-attestation.mjs";
import { proofVerifierIdentity } from "../../storage/proofs/proof-verifier-identity.mjs";
import { expectedReleaseDomains, validateReleaseDomains } from "./release-semantic-domains.mjs";
import { markVerifiedDomains } from "../../document/domain/domain-proof-brand.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export async function domainVerifierIdentities(root = sourceRoot) {
  const [core, attachment, catalog] = await Promise.all([
    proofVerifierIdentity({
      root,
      entries: [
        "srcs/compiler/document/domain/domain-proof-memo.mjs",
        "srcs/compiler/semantic/evidence/semantic-audit-reader.mjs",
      ],
    }),
    proofVerifierIdentity({ root, entries: ["srcs/compiler/document/domain/domain-proof-attestation.mjs"] }),
    proofVerifierIdentity({
      root,
      entries: [
        "srcs/compiler/reader/proofs/reader-catalog-proof-kernel.mjs",
        "srcs/src/shared/reader/reader-features.mjs",
        "srcs/src/shared/navigation/reader-symbol-search.mjs",
      ],
    }),
  ]);
  return { core: core.identity, attachment: attachment.identity, catalog: catalog.identity };
}
export async function authenticateReleaseDomains(manifest, report, proof, { memoDirectory, verifiers } = {}) {
  if (proof?.schema === "DeliveredSemanticDomains/2") {
    verifiers ??= await domainVerifierIdentities();
    if (
      proof.proofs?.verifier !== verifiers.core ||
      proof.proofs?.attachmentVerifier !== verifiers.attachment
    )
      throw Error("domain proof verifier changed; regenerate the attachment");
    const expected = expectedReleaseDomains(report),
      refs = new Map(
        report.deliveries.filter((row) => row.index?.hash).map((row) => [row.index.hash, row.index]),
      );
    if (!Array.isArray(proof.cases) || proof.cases.length !== expected.size)
      throw Error("incomplete domain certificates");
    const memo = new ProofMemo(
      memoDirectory ?? path.join(manifest.origin, ".cache/semantic-proofs/domains-v1"),
    );
    await memo.store.withLease(async () => {
      for (const item of proof.cases) {
        if (!expected.has(keyOf(item.index, item.file, item.variant ?? "default")))
          throw Error("unexpected domain certificate");
        const result = await domainAttestation({
          memo,
          verifier: verifiers.attachment,
          coreVerifier: verifiers.core,
          input: { index: refs.get(item.index), file: item.file, variant: item.variant, budget: item.budget },
          lookup: true,
        });
        if (
          !result ||
          result.key !== item.certificate ||
          keyOf(result.value.domain) !== keyOf(withoutCertificate(item))
        )
          throw Error("missing or changed domain certificate");
      }
    });
    markVerifiedDomains(proof);
  }
  validateReleaseDomains(manifest, report, proof);
  return proof;
}
function withoutCertificate({ certificate, ...domain }) {
  return domain;
}
