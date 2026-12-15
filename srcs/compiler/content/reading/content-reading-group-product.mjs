import { fileURLToPath } from "node:url";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { prepareContentReadingGroups } from "./content-reading-groups.mjs";
import { LogicalOutputCatalog, logicalOutputEntries } from "../../logical/storage/logical-output-catalog.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRefValid, logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const unavailable = () =>
  Object.assign(Error("Completed reading groups are unavailable"), { code: "PAGE_PAYLOADS_UNAVAILABLE" });
export const contentReadingGroupNodeKey = (product) =>
  keyOf("compiler-node/v1", "content-reading-groups", 1, { page: product.page, input: product.input }, [
    product.implementation,
    product.readingImplementation,
  ]);

/** The completed product names private group ranges and public scope payloads.
 * Typed retention follows those references; this declaration is not a claim
 * that every descendant has been read again during cache admission. */
export async function readContentReadingGroupProduct(store, reference) {
  if (!hash(reference?.key) || !hash(reference.result)) throw unavailable();
  const memoBytes = await store.get(reference.result);
  if (!memoBytes) throw unavailable();
  const memo = JSON.parse(memoBytes);
  if (!hash(memo.body)) throw unavailable();
  return { body: memo.body, product: await readBody(store, memo.body, reference.key) };
}

async function readBody(store, body, key) {
  const bytes = await store.get(body);
  if (!bytes) throw unavailable();
  const product = JSON.parse(bytes);
  if (
    product.version !== 1 ||
    product.kind !== "content-reading-groups" ||
    typeof product.page !== "string" ||
    !hash(product.input) ||
    !hash(product.implementation) ||
    !hash(product.readingImplementation) ||
    (product.groups !== undefined && !logicalRangeRefValid(product.groups)) ||
    (product.scopes !== undefined && !logicalRangeRefValid(product.scopes)) ||
    !logicalRangeRefValid(product.outputs) ||
    product.input !== keyOf(product.inputs) ||
    key !== contentReadingGroupNodeKey(product)
  )
    throw unavailable();
  return product;
}

/** Source/search envelopes may change while all actual reading inputs stay
 * identical. Complete this derivation independently of physical pack placement. */
export async function prepareContentReadingGroupProduct(options) {
  const { session, store, products, mountGroups, payloads, page, signal, completed } = options;
  if (!products?.source && !products?.composition) return { groups: mountGroups };
  const json = async (body) => {
      signal?.throwIfAborted();
      const bytes = await store.get(body);
      if (!bytes) throw unavailable();
      return JSON.parse(bytes);
    },
    source = products.source ? await json(products.source) : null,
    composition = products.composition ? await json(products.composition) : null,
    document = composition?.document ?? source?.content?.document,
    sources = source ? [source.contributions ?? null] : [];
  if (composition?.placedSources)
    for await (const { value } of logicalRangeRows(
      composition.placedSources,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    ))
      sources.push((await json(value.body)).contributions ?? null);
  const inputs = { manifest: document?.manifest ?? null, mountGroups: mountGroups ?? null, sources },
    input = keyOf(inputs),
    root = fileURLToPath(new URL("../../../../", import.meta.url)),
    closure = await semanticModuleClosure(["srcs/compiler/content/reading/content-reading-groups.mjs"], {
      root,
      packageLocks: ["srcs/package-lock.json"],
    }),
    readingImplementation = keyOf(
      "physical-reading-groups/2",
      closure.identity,
      process.version,
      process.versions.v8,
      process.versions.zlib,
    ),
    producer = await semanticModuleClosure(
      ["srcs/compiler/content/reading/content-reading-group-product.mjs"],
      {
        root,
        packageLocks: ["srcs/package-lock.json"],
      },
    ),
    implementation = keyOf(
      "content-reading-group-product/1",
      producer.identity,
      process.version,
      process.versions.v8,
      process.versions.zlib,
    );
  const nodeKey = contentReadingGroupNodeKey({ page, input, implementation, readingImplementation });
  const restoreBody = async (body) => {
    product = await readBody(store, body, nodeKey);
    if (product.groups) await readStoredLogicalRange(store, product.groups, signal);
    if (product.scopes) await readStoredLogicalRange(store, product.scopes, signal);
    await readStoredLogicalRange(store, product.outputs, signal);
  };
  let product,
    prior,
    previousProduct,
    prepared = false;
  if (!session.force)
    for (const reference of [options.previousReading, options.previous?.reading]) {
      if (!reference) continue;
      try {
        const candidate = await readContentReadingGroupProduct(store, reference);
        if (
          !previousProduct &&
          candidate.product.page === page &&
          candidate.product.readingImplementation === readingImplementation
        )
          previousProduct = candidate.product;
        if (reference.key !== nodeKey) continue;
        await restoreBody(candidate.body);
        prior = candidate;
        break;
      } catch (error) {
        if (!["PAGE_PAYLOADS_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code)) throw error;
      }
    }
  const result = await session.node(
    "content-reading-groups",
    1,
    { page, input },
    [implementation, readingImplementation],
    async () => {
      if (prior) return { body: prior.body };
      prepared = true;
      const catalog = await LogicalOutputCatalog.open(store, signal);
      try {
        const reading = await prepareContentReadingGroups({ ...options, previousProduct, payloads: catalog });
        product = {
          version: 1,
          kind: "content-reading-groups",
          page,
          input,
          inputs,
          implementation,
          ...reading,
          outputs: await catalog.finish(),
        };
        return { body: await store.put(JSON.stringify(product)) };
      } finally {
        await catalog.dispose();
      }
    },
    {
      signal,
      verify: (value) => hash(value?.body),
      restore: async (value) => {
        try {
          await restoreBody(value.body);
          return true;
        } catch (error) {
          if (!["PAGE_PAYLOADS_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code)) throw error;
          return false;
        }
      },
    },
  );
  const reference = { key: result.key, result: result.digest };
  await completed?.(reference);
  if (!options.deferOutputs)
    for await (const [file, body] of logicalOutputEntries(store, product.outputs, signal))
      payloads.includeOutput(file, body);
  return {
    groups: product.groups,
    outputs: product.outputs,
    ...(product.scopes ? { scopes: product.scopes } : {}),
    readingImplementation: product.readingImplementation,
    ...(product.contentRoot ? { contentRoot: product.contentRoot } : {}),
    ...(product.flowRoot ? { flowRoot: product.flowRoot } : {}),
    ...(product.textLayoutRoot ? { textLayoutRoot: product.textLayoutRoot } : {}),
    reading: reference,
    work: { pageReadingGroupsBuilt: Number(prepared), pageReadingGroupsReused: Number(!prepared) },
  };
}
