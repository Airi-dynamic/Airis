/** Actual proof construction and acceptance rules. Fingerprinted together with
 * the kernel; filesystem location, tracing and orchestration are not inputs. */
import { keyOf } from "../../storage/content-identity.mjs";
import {
  auditBinding,
  auditPageRef,
  decodeAuditEnvelope,
  readAuditPage,
} from "./reader-audit-proof-kernel.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function envelopeRecipe(descriptor, expected, verifier) {
  const inputs = auditBinding(descriptor, expected);
  return {
    kind: "owned-reader-audit-envelope",
    verifier,
    inputs,
    accept: (value) =>
      value?.schema === "OwnedReaderAuditEnvelope/1" &&
      keyOf(value.binding) === keyOf(inputs) &&
      sha(value.pageSet),
  };
}
export function proveReaderAudit(memo, descriptor, expected, { verifier, load, onDecoded = () => {} }) {
  return memo.prove({
    ...envelopeRecipe(descriptor, expected, verifier),
    run: async () => {
      const bytes = await load(descriptor),
        envelope = decodeAuditEnvelope(bytes, descriptor, expected);
      const pages = envelope.pages.map(auditPageRef);
      const set = await memo.prove({
        kind: "owned-reader-audit-pages",
        verifier,
        inputs: { pages, records: envelope.records },
        accept: (value) =>
          value?.schema === "OwnedReaderAuditPages/1" &&
          value.records === envelope.records &&
          Array.isArray(value.pages) &&
          value.pages.length === pages.length &&
          value.pages.every((row, i) => sha(row.proof) && keyOf(row.page) === keyOf(pages[i])),
        run: async () => {
          const completed = [];
          for (let at = 0; at < pages.length; at += 8) {
            const results = await Promise.allSettled(
              pages.slice(at, at + 8).map(async (page) => {
                const item = await memo.prove({
                  kind: "owned-reader-audit-page",
                  verifier,
                  inputs: { page },
                  accept: (value) =>
                    value?.schema === "OwnedReaderAuditPage/1" && keyOf(value.page) === keyOf(page),
                  run: async () => {
                    const objects = new Map(),
                      rows = await readAuditPage(async (hash) => {
                        const contents = await load({ hash });
                        if (contents) objects.set(hash, contents);
                        return contents;
                      }, page);
                    onDecoded(rows.length);
                    // A composed raw page owns all compressed children, not only its
                    // small manifest. Never certify a page before its dependencies commit.
                    for (const [hash, contents] of objects)
                      await memo.store.publish("objects", hash, contents);
                    return { schema: "OwnedReaderAuditPage/1", page };
                  },
                });
                return { page, proof: item.key };
              }),
            );
            const failed = results.find((row) => row.status === "rejected");
            if (failed) throw failed.reason;
            completed.push(...results.map((row) => row.value));
          }
          return { schema: "OwnedReaderAuditPages/1", records: envelope.records, pages: completed };
        },
      });
      await memo.store.publish("objects", descriptor.hash, bytes);
      return {
        schema: "OwnedReaderAuditEnvelope/1",
        binding: auditBinding(descriptor, expected),
        pageSet: set.key,
      };
    },
  });
}
