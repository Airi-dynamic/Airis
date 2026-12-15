import { canonical, digest } from "../../storage/content-identity.mjs";
import { closedContributionDirectory, closedContributionNodeKey } from "./closed-contribution-directory.mjs";
import { visitLogicalMountGroupResources } from "../../logical/composition/logical-mount-groups.mjs";
import {
  encodeClosedContributionProduct,
  encodeSourceStructureContribution,
} from "./closed-contribution-value.mjs";

export { closedContributionInput } from "./closed-contribution-input.mjs";

export async function openClosedContributionProducts({
  store,
  session,
  implementation,
  analysisKey,
  previous,
  previousOwned = false,
  signal,
  onWork,
  completed,
}) {
  const directory = closedContributionDirectory(store, signal),
    old = [],
    prior = new Map(),
    current = new Map(),
    decoded = new Map();
  if (previous) {
    try {
      for await (const entry of directory.rows(previous)) {
        old.push(entry);
        prior.set(entry.occurrence, entry);
      }
    } catch (error) {
      if (error.code !== "CLOSED_CONTRIBUTION_UNAVAILABLE") throw error;
      previous = null;
      old.length = 0;
      prior.clear();
    }
  }
  const load = async (entry) => {
    if (!entry) return null;
    if (decoded.has(entry.body)) return decoded.get(entry.body);
    const bytes = await store.get(entry.body);
    if (!bytes) return null;
    const value = JSON.parse(bytes);
    if (
      value.version !== 1 ||
      !["closed-contribution-product", "source-structure-contribution"].includes(value.kind) ||
      value.occurrence !== entry.occurrence ||
      value.input !== entry.input ||
      value.implementation !== implementation ||
      value.analysisKey !== analysisKey
    )
      return null;
    decoded.set(entry.body, value);
    return value;
  };
  let reused = 0,
    built = 0,
    pendingBytes = 0;
  const pending = [],
    flush = async () => {
      if (!pending.length) return;
      const entries = pending.slice(0, 32);
      await completed?.(entries);
      pending.splice(0, entries.length);
      pendingBytes = 0;
    };
  return {
    flush,
    async preparation(occurrence, input) {
      const entry = prior.get(occurrence);
      const product = entry?.input === input ? await load(entry) : null;
      return product?.prepared ?? null;
    },
    async prior(occurrence, input) {
      const entry = prior.get(occurrence);
      return entry?.input === input ? load(entry) : null;
    },
    async complete({ occurrence, input, prepared, boundary, compute, accept }) {
      let product;
      const restore = async ({ body }) => {
        product = await load({ occurrence, input, body });
        const accepted = Boolean(
          product?.kind === "closed-contribution-product" &&
          product.boundary === boundary &&
          (await store.has(product.content.document.manifest)),
        );
        if (!accepted) return false;
        try {
          const priorEntry = prior.get(occurrence);
          // The current output already owns this exact completed product and
          // its resource closure. Hand its roots to composition directly;
          // physical delivery and typed retention consume them independently.
          const owned = previousOwned && priorEntry?.input === input && priorEntry.body === body;
          if (!owned)
            await visitLogicalMountGroupResources(store, product.content.document.mountGroups, { signal });
        } catch (error) {
          if (!["LOGICAL_RANGE_UNAVAILABLE", "LOGICAL_OUTPUTS_UNAVAILABLE"].includes(error.code)) throw error;
          return false;
        }
        return !accept || (await accept(product.content));
      };
      const previousEntry = previousOwned && session && !session.force ? prior.get(occurrence) : null;
      if (previousEntry?.input === input && previousEntry.locator) {
        const candidate = await load(previousEntry),
          locator = previousEntry.locator;
        // The accepted source already owns this exact completed export. Keep
        // its original completion evidence, while still restoring the current
        // member binding and checking the actual native boundary below.
        if (
          candidate &&
          locator.key === closedContributionNodeKey(candidate) &&
          locator.result === digest(canonical({ body: previousEntry.body })) &&
          (await restore(previousEntry))
        ) {
          current.set(occurrence, previousEntry);
          reused++;
          onWork?.({ logicalContributionsBuilt: built, logicalContributionsReused: reused });
          return product;
        }
      }
      let computed = false;
      const produce = async () => {
        computed = true;
        const encoded = encodeClosedContributionProduct({
          occurrence,
          input,
          implementation,
          analysisKey,
          boundary,
          prepared,
          content: await compute(),
        });
        product = encoded.product;
        return { body: await store.put(encoded.bytes) };
      };
      const result = session
        ? await session.node(
            "closed-contribution-product",
            1,
            { occurrence, input, boundary },
            [implementation, analysisKey],
            produce,
            { signal, verify: (value) => /^[a-f0-9]{64}$/u.test(value?.body), restore },
          )
        : { value: await produce() };
      const locator = session ? { key: result.key, result: result.digest } : null;
      current.set(occurrence, {
        occurrence,
        input,
        body: result.value.body,
        ...(locator ? { locator } : {}),
      });
      if (completed && locator) {
        pending.push({ occurrence, ...locator });
        pendingBytes +=
          prepared?.row.block?.utf8Bytes ?? product.content.document.work?.logicalDocumentBytes ?? 0;
        // Share the native preparation's bounded input window. A complete
        // diagram or large component must survive a hard stop; small units
        // share one durable group, with normal failure/cancellation flushed
        // by the source's existing finally block.
        if (prepared?.facts.evidence.diagram || pending.length >= 32 || pendingBytes >= 4 * 2 ** 20)
          await flush();
      }
      if (computed) built++;
      else reused++;
      onWork?.({ logicalContributionsBuilt: built, logicalContributionsReused: reused });
      return product;
    },
    async structure({ occurrence, input, prepared }) {
      const oldEntry = prior.get(occurrence),
        retained = oldEntry?.input === input ? await load(oldEntry) : null;
      if (retained?.kind === "source-structure-contribution") current.set(occurrence, oldEntry);
      else {
        const body = await store.put(
          encodeSourceStructureContribution({
            occurrence,
            input,
            implementation,
            analysisKey,
            prepared,
          }),
        );
        current.set(occurrence, { occurrence, input, body });
      }
    },
    async finish(occurrences = current.keys()) {
      const next = [];
      for await (const occurrence of occurrences) {
        const row = current.get(occurrence);
        if (!row) throw Error("Native contribution lost its completed export product");
        next.push(row);
      }
      let from = 0,
        suffix = 0;
      const equal = (a, b) => a && b && canonical(a) === canonical(b);
      while (from < old.length && from < next.length && equal(old[from], next[from])) from++;
      while (
        suffix < old.length - from &&
        suffix < next.length - from &&
        equal(old[old.length - 1 - suffix], next[next.length - 1 - suffix])
      )
        suffix++;
      if (from === old.length && from === next.length) return previous;
      return directory.splice(
        previous,
        from,
        old.length - from - suffix,
        next.slice(from, next.length - suffix),
        old,
      );
    },
  };
}
