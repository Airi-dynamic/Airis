/** Rebind only a completed collection's diagnostic report to its consumer.
 * Semantic contents and compilation context do not change with delivery IDs. */
import { canonical } from "../../storage/content-identity.mjs";
import { SEMANTIC_VALIDATION_VERSION } from "../../symbols/semantic-validation-record.mjs";
import { ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
// Reports are independent; issuing them together lets the proof store commit
// their rebinds in shared transactions instead of one transaction per report.
export async function bindCollectionEvidence(store, collection, { snapshot, request }) {
  return mapPool(collection.evidence, ioConcurrency(collection.evidence.length), async (evidence) => {
    const bytes = await store.get(evidence.report);
    if (!bytes) throw Error("missing retained collection diagnostic report");
    const report = JSON.parse(bytes);
    if (
      report.version !== SEMANTIC_VALIDATION_VERSION ||
      report.snapshot !== snapshot ||
      report.request !== collection.request ||
      report.buildContext !== evidence.buildContext ||
      report.output?.backend !== evidence.backend ||
      report.failures?.length !== 0
    )
      throw Error("diagnostic binding differs from completed collection");
    return {
      ...evidence,
      report:
        request === collection.request ? evidence.report : await store.put(canonical({ ...report, request })),
    };
  }).catch((error) => {
    // Keep the first report's own failure, as the sequential binding reported it.
    throw error instanceof AggregateError ? error.errors[0] : error;
  });
}
