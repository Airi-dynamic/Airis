import { keyOf } from "../../storage/content-identity.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const unavailable = () =>
  Object.assign(Error("Completed reading semantics are unavailable"), { code: "PAGE_PAYLOADS_UNAVAILABLE" });
export const contentReadingSemanticNodeKey = (product) =>
  keyOf("compiler-node/v1", "native-reading-semantics", 1, { page: product.page, input: product.input }, [
    product.implementation,
  ]);

/** A completed root reuses the existing native segment and shell products. */
export async function readContentReadingSemanticProduct(store, reference, expected = {}) {
  let body = reference?.body;
  if (!body) {
    if (!hash(reference?.key) || !hash(reference.result)) throw unavailable();
    const memo = await store.get(reference.result);
    if (!memo) throw unavailable();
    body = JSON.parse(memo).body;
  }
  if (!hash(body)) throw unavailable();
  const bytes = await store.get(body);
  if (!bytes) throw unavailable();
  const product = JSON.parse(bytes);
  if (
    product.version !== 1 ||
    product.kind !== "native-reading-semantics" ||
    typeof product.page !== "string" ||
    !hash(product.input) ||
    !hash(product.implementation) ||
    product.rowImplementation !== product.implementation ||
    product.input !== keyOf(product.inputs) ||
    !["source", "segments", "sharedEntries", "placementValues", "semanticOutputs"].every((field) =>
      logicalRangeRefValid(product[field]),
    ) ||
    product.layoutRoot !== product.source.digest ||
    !hash(product.flowRoot) ||
    !hash(product.contentRoot) ||
    (reference.key && reference.key !== contentReadingSemanticNodeKey(product)) ||
    Object.entries(expected).some(([key, value]) => product[key] !== value)
  )
    throw unavailable();
  return product;
}
