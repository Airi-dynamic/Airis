import { commentsEnabled } from "../../document/title/collection-checks.mjs";
import { batchObservation } from "../../../platform/task-adapters.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { assertAuthoredAudit } from "../document-quality.mjs";
import { checkDocumentCode } from "../../document/syntax/document-code-contract.mjs";
import { checkAuthoredCode } from "./authored-code-check.mjs";
export { checkAuthoredCode } from "./authored-code-check.mjs";
const passed = new Map(),
  limit = 2048;
const estimate = (document) => Math.max(1, document.input.size ?? 1);
/** Global lexical admission remains before semantic collection. A bounded input
 * window owns Markdown; the shared proof WorkBudget controls execution. */
export async function captureAuthoredCodeAdmission(
  documents,
  {
    snapshot,
    algorithm,
    previous,
    preview = false,
    force = false,
    check = checkDocumentCode,
    resolveAudit,
    concurrency = 1,
    maxRetainedBytes = 64 * 2 ** 20,
    memoryBytes = Infinity,
    signal,
    settle,
    onAdmitted,
    refreshBudget,
    currentBudget,
  } = {},
) {
  if (preview && !resolveAudit) return documents;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || !(maxRetainedBytes > 0) || !(memoryBytes > 0))
    throw Error("Invalid authored admission resource budget");
  const probe = batchObservation(documents.length, { action: "检查作者代码与摘抄门禁", unit: "文档" });
  const result = [],
    errors = [],
    seenErrors = new Set();
  const remember = (error) => {
    if (error instanceof AggregateError) {
      for (const child of error.errors) remember(child);
      return;
    }
    if (!seenErrors.has(error)) {
      seenErrors.add(error);
      errors.push(error);
    }
  };
  const visit = async (document, index) => {
    const finish = probe?.enter(document, index);
    try {
      signal?.throwIfAborted();
      if (!commentsEnabled(document)) {
        finish?.();
        return {
          value: {
            ...document,
            authoredAudit: null,
            authoredCodeKey: keyOf("disabled-author-check/1", document.input.hash),
            qualityAlgorithm: algorithm,
          },
        };
      }
      const key = keyOf("authored-code-preflight/1", algorithm, document.input.hash);
      if (resolveAudit) {
        const audit = await resolveAudit(
          {
            document: document.sourcePath,
            markdown: () => snapshot.text(document.sourcePath),
            markdownHash: document.input.hash,
            markdownBytes: document.input.size,
            algorithm,
          },
          { required: !preview },
        );
        if (!preview)
          assertAuthoredAudit(audit, {
            algorithm,
            inputDigest: document.input.hash,
            sourcePath: document.sourcePath,
          });
        const value = {
          ...document,
          authoredCodeKey: key,
          authoredAudit: audit,
          qualityAlgorithm: algorithm,
        };
        // A completed document may prepare its source proof while other pure
        // author checks run. Global semantic admission still awaits this pass.
        if (!preview) onAdmitted?.(value);
        finish?.();
        return { value };
      }
      const before = previous?.docs?.[document.id];
      const committed = previous?.commentPolicy?.mode === "strict" && before?.authoredCodeKey === key;
      if (force || !(committed || passed.has(key))) {
        const markdown = await snapshot.text(document.sourcePath);
        checkAuthoredCode(markdown, { check, sourcePath: document.sourcePath });
        passed.delete(key);
        passed.set(key, true);
        if (passed.size > limit) passed.delete(passed.keys().next().value);
      }
      finish?.();
      return { value: { ...document, authoredCodeKey: key } };
    } catch (error) {
      finish?.(error);
      return { error };
    }
  };
  try {
    if (preview) {
      for (let from = 0; from < documents.length;) {
        signal?.throwIfAborted();
        let to = from,
          retained = 0,
          working = 0;
        while (to < documents.length && to - from < concurrency) {
          const bytes = estimate(documents[to]),
            charge = Math.max(512 * 2 ** 20, bytes * 24);
          if (to > from && (retained + bytes > maxRetainedBytes || working + charge > memoryBytes)) break;
          retained += bytes;
          working += charge;
          to++;
        }
        // Each job catches its own error: no cleanup races against detached checks.
        const outcomes = await Promise.all(
          documents.slice(from, to).map((document, index) => visit(document, from + index)),
        );
        for (const outcome of outcomes)
          if (outcome.error) remember(outcome.error);
          else result.push(outcome.value);
        try {
          await settle?.();
        } catch (error) {
          remember(error);
        }
        signal?.throwIfAborted();
        from = to;
      }
    } else {
      const pending = new Set(),
        authorErrors = [];
      let next = 0,
        retained = 0,
        working = 0;
      const admit = () => {
        const limits = currentBudget?.() ?? { concurrency, memoryBytes };
        if (!Number.isSafeInteger(limits.concurrency) || limits.concurrency < 1 || !(limits.memoryBytes > 0))
          throw Error("Invalid live authored admission resource budget");
        while (next < documents.length && pending.size < limits.concurrency) {
          const index = next,
            document = documents[index];
          const bytes = estimate(document),
            charge = Math.max(512 * 2 ** 20, bytes * 24);
          // Preserve the original single-oversized-input diagnostic path.
          if (pending.size && (retained + bytes > maxRetainedBytes || working + charge > limits.memoryBytes))
            break;
          next++;
          retained += bytes;
          working += charge;
          const job = visit(document, index)
            .then(
              (outcome) => {
                if (outcome.error) authorErrors[index] = outcome.error;
                else result[index] = outcome.value;
              },
              (error) => {
                authorErrors[index] = error;
              },
            )
            .finally(() => {
              pending.delete(job);
              retained -= bytes;
              working -= charge;
            });
          pending.add(job);
        }
      };
      try {
        while (next < documents.length || pending.size) {
          signal?.throwIfAborted();
          await refreshBudget?.();
          signal?.throwIfAborted();
          admit();
          // Replenish after any completion, retaining ordinal results above.
          if (pending.size) await Promise.race(pending);
        }
      } finally {
        // Failure/cancellation still joins every submitted author and its
        // deferred writer before the caller may release captured inputs.
        for (const outcome of await Promise.allSettled(pending))
          if (outcome.status === "rejected") remember(outcome.reason);
        for (const error of authorErrors) if (error) remember(error);
        try {
          await settle?.();
        } catch (error) {
          remember(error);
        }
      }
      signal?.throwIfAborted();
    }
    if (errors.length)
      throw new AggregateError(errors, "authored code admission failed before semantic collection");
    return result;
  } finally {
    probe?.end(errors.length > 0 || Boolean(signal?.aborted));
  }
}
