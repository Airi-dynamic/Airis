/** Reuse successful report checks from owned immutable bytes, not mutable CAS
 * timestamps. Each report is independent of unrelated navigation-root changes. */
import { fileURLToPath } from "node:url";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { NavigationCodecGraph } from "../../navigation/records/navigation-codec.mjs";
import { semanticModuleClosure } from "./semantic-module-closure.mjs";
import { withNavigationInputStore } from "../../navigation/inputs/navigation-input-capture.mjs";
import {
  assertSemanticValidation,
  verifySemanticEvidenceWithReader,
} from "../../symbols/symbols-validation.mjs";
import {
  independentContextValidation,
  assertIndependentChild,
} from "../../navigation/navigation-context-contract.mjs";
import {
  semanticEvidenceRecipe,
  evidenceCoreIndex,
  semanticIndexDeclaration,
  sameSemanticEvidence,
} from "./semantic-evidence-proof-kernel.mjs";

export async function verifyOwnedSemanticEvidence(cache, index, { read } = {}) {
  const declaration = semanticIndexDeclaration(index);
  assertSemanticValidation(declaration);
  const started = performance.now(),
    work = { reportsRead: 0, reportBytesRead: 0, executedReports: 0, reusedReports: 0, contextsRead: 0 };
  return withNavigationInputStore(cache, async (memo) => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const closure = await semanticModuleClosure(
      ["srcs/compiler/semantic/evidence/semantic-evidence-proof.mjs"],
      {
        root,
        packageLocks: ["srcs/package-lock.json"],
      },
    );
    const verifier = keyOf("SemanticEvidenceReportVerifier/1", closure.identity),
      store = new ContentStore(cache),
      source = read ?? ((hash) => store.get(hash));
    const graph = new NavigationCodecGraph(".");
    graph.store.get = source;
    const proofs = [];
    async function verify(current) {
      const validation = assertSemanticValidation(current);
      if (independentContextValidation(current)) {
        const expected = [];
        for (const [name, ref] of Object.entries(current.variants)) {
          const child = assertIndependentChild(current, name, await graph.read(ref));
          work.contextsRead++;
          await verify(child);
          expected.push(
            ...child.validation.evidence.map((item) => ({ ...item, variant: name, request: child.request })),
          );
        }
        if (!sameSemanticEvidence(expected, validation.evidence))
          throw Error("independent wrapper evidence differs from its exact child proofs");
        return keyOf(validation);
      }
      for (const evidence of validation.evidence) {
        const inputs = {
          snapshot: current.snapshot,
          request: current.request,
          evidence: {
            backend: evidence.backend,
            buildContext: evidence.buildContext,
            report: evidence.report,
          },
        };
        const recipe = semanticEvidenceRecipe(inputs, verifier);
        const proof = await memo.prove({
          ...recipe,
          run: async () => {
            let report;
            const result = await verifySemanticEvidenceWithReader(evidenceCoreIndex(inputs), async (hash) => {
              if (hash !== evidence.report) throw Error("unexpected semantic report dependency");
              const bytes = await source(hash);
              work.reportsRead++;
              work.reportBytesRead += bytes?.length ?? 0;
              if (bytes && digest(bytes) === hash) report = await memo.store.put(bytes);
              return bytes;
            });
            work.executedReports++;
            return { schema: "OwnedSemanticEvidenceReport/1", validation: result, report };
          },
        });
        if (proof.status === "reused") work.reusedReports++;
        proofs.push({ key: proof.key, report: evidence.report, verifier });
      }
      return keyOf(validation);
    }
    const validation = await verify(declaration);
    return {
      schema: "OwnedSemanticEvidence/1",
      validation,
      proofs,
      work: { ...work, elapsedMs: performance.now() - started },
      storage: { ...memo.store.metrics },
    };
  });
}
