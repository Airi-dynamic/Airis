/** Reuse a successful production gate only while all of its actual reports
 * retain their authenticated identity. Explicit full validation bypasses it. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { observeFileStamp as observe } from "../../storage/dependencies/file-stamp.mjs";
import { assertSemanticValidation, verifySemanticEvidence } from "../../symbols/symbols-validation.mjs";
import { semanticModuleClosure } from "./semantic-module-closure.mjs";
import { semanticEvidenceRecipe } from "./semantic-evidence-proof-kernel.mjs";
import { withNavigationInputStore } from "../../navigation/inputs/navigation-input-capture.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { ioConcurrency } from "../../../scripts/config/hardware.mjs";
const proofs = new Map();

async function ownedReports(cache, declaration) {
  if (
    declaration.contexts ||
    !declaration.evidence.length ||
    !observe(path.join(cache, "navigation-owned-v1/proofs.sqlite"))
  )
    return null;
  // Match the producer's exact verifier identity. Looking up a missing proof
  // leaves the report on the ordinary validator path without storing a copy.
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    ["srcs/compiler/semantic/evidence/semantic-evidence-proof.mjs"],
    {
      root,
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  const verifier = keyOf("SemanticEvidenceReportVerifier/1", closure.identity);
  const { snapshot, request } = declaration;
  return withNavigationInputStore(cache, async (memo) => {
    const reports = [];
    for (const { backend, buildContext, report } of declaration.evidence) {
      const proof = await memo.lookup(
        semanticEvidenceRecipe({ snapshot, request, evidence: { backend, buildContext, report } }, verifier),
      );
      if (!proof) return null;
      reports.push(proof.value.report);
    }
    return reports;
  });
}

export async function verifyResidentSemanticEvidence(
  cache,
  index,
  { full = false, verify = verifySemanticEvidence } = {},
) {
  const declaration = assertSemanticValidation(index),
    store = new ContentStore(cache);
  const key = keyOf(path.resolve(cache), declaration),
    files = [
      ...declaration.evidence.map((item) => store.file(item.report)),
      ...Object.values(declaration.contexts ?? {}).map((item) => store.file(item.index)),
    ];
  const before = files.map(observe),
    known = proofs.get(key);
  if (
    !full &&
    known?.verify === verify &&
    before.every((item, n) => item && known.reports[n]?.stable && known.reports[n].stamp === item.stamp)
  ) {
    proofs.delete(key);
    proofs.set(key, known);
    return known.result;
  }
  proofs.delete(key);
  const retained =
    !full && verify === verifySemanticEvidence
      ? await ownedReports(cache, declaration).catch((error) => {
          if (error.name === "AbortError") throw error;
          return null;
        })
      : null;
  // An owned result proves the report's semantics, not continued availability
  // of the report in the current CAS. Authenticate those files as before.
  const available =
    retained &&
    (
      await mapBoundedIO(retained, ioConcurrency(retained.length), ({ hash, bytes }) =>
        store.has(hash, bytes),
      )
    ).every(Boolean);
  const result = available ? keyOf(declaration) : await verify(cache, index);
  const after = files.map(observe);
  if (after.every((item, n) => item?.stable && before[n]?.stable && before[n].stamp === item.stamp)) {
    proofs.set(key, { verify, result, reports: after });
    while (proofs.size > 512) proofs.delete(proofs.keys().next().value);
  }
  return result;
}
