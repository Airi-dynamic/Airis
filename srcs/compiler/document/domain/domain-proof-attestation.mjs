/** Small, immutable certificate for a fully validated domain proof. Detailed
 * query evidence remains in the original ProofMemo; attachment never broadens
 * its scope or drops an index identity / query budget / verifier dependency. */
import { validateReleaseDomains } from "../../publication/inputs/release-semantic-domains.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const fields = [
  "index",
  "selectedIndex",
  "file",
  "variant",
  "project",
  "request",
  "snapshot",
  "sourceHash",
  "schema",
  "status",
  "complete",
  "work",
  "budget",
  "ranges",
];
export function domainAttestation({ memo, verifier, coreVerifier, input, full, lookup = false }) {
  const budget = input.budget ?? 200000,
    variant = input.variant ?? "default";
  const options = {
    kind: "delivered-domain-attestation",
    version: 1,
    verifier,
    inputs: { index: input.index, file: input.file, variant, budget, coreVerifier },
    accept: (value) =>
      value?.schema === "DeliveredDomainAttestation/1" &&
      value.domain?.schema === "DeliveredSemanticDomain/1" &&
      value.domain.status === "passed-scoped" &&
      value.domain.index === input.index.hash &&
      value.domain.file === input.file &&
      value.domain.variant === variant &&
      value.domain.budget === budget &&
      value.domain.complete === false &&
      sha(value.proof?.key) &&
      sha(value.proof?.digest),
    run: async () => {
      const result = await full(),
        domain = result.value;
      if (!sha(result.key)) throw Error("domain certificate requires a completed proof node");
      // Reuse the production contract, not a weakened copy of its shape checks.
      // Release attachment is neutral here and checked against the real release
      // by the consumer. Only semantic identity belongs in this proof core.
      const release = {
        identity: keyOf("domain-neutral-release"),
        artifact: keyOf("domain-neutral-artifact"),
        snapshot: domain.snapshot,
      };
      const delivery = {
        bound: true,
        status: "partial-requires-scope-audit",
        index: input.index,
        file: input.file,
        project: domain.project,
        request: domain.request,
        snapshot: domain.snapshot,
        contextCoverage: [{ variant, status: "partial-requires-scope-audit", sourceHash: domain.sourceHash }],
      };
      validateReleaseDomains(
        { identity: release.identity, artifact: release.artifact, inputs: { snapshot: release.snapshot } },
        { deliveries: [delivery] },
        {
          schema: "DeliveredSemanticDomains/1",
          release,
          status: "passed",
          expected: 1,
          examined: 1,
          cases: [domain],
          failures: [],
        },
      );
      const summary = Object.fromEntries(fields.map((name) => [name, domain[name]]));
      return {
        schema: "DeliveredDomainAttestation/1",
        domain: summary,
        proof: { key: result.key, digest: keyOf(domain) },
        counts: {
          hovers: domain.hover.count,
          navigation: Object.fromEntries(
            Object.entries(domain.navigation).map(([name, value]) => [name, value.queries.length]),
          ),
        },
      };
    },
  };
  return lookup ? memo.lookup(options) : memo.prove(options);
}
