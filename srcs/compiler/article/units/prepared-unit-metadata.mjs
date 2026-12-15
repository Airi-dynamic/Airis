import { canonical, digest } from "../../storage/content-identity.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const preparedMetadataFields = Object.freeze(["analysis", "facts", "presentation", "delivery"]);
/** Intrinsic addresses only: analysisKey/cacheReused are added after production.
 * Incomplete legacy references retain their existing loose read semantics. */
export function preparedMetadataTuple(reference) {
  if (
    ![reference?.analysis, reference?.facts, reference?.presentation].every(sha) ||
    (reference.delivery != null && !sha(reference.delivery))
  )
    return null;
  const addresses = [reference.analysis, reference.facts, reference.presentation, reference.delivery ?? null];
  return {
    key: digest(canonical(["prepared-unit-metadata/1", ...addresses])),
    analysis: reference.analysis,
    addresses,
  };
}
const readLoose = (store, hash) =>
  typeof store.getAuthenticated === "function" ? store.getAuthenticated(hash) : store.get(hash);
export async function readPreparedMetadata(store, reference, fields, { signal } = {}) {
  signal?.throwIfAborted();
  reference = { ...reference };
  const selected = [...new Set(fields)];
  if (selected.some((field) => !preparedMetadataFields.includes(field)))
    throw Error("invalid prepared metadata field");
  const packed =
    preparedMetadataTuple(reference) && typeof store.readPreparedMetadata === "function"
      ? await store.readPreparedMetadata(reference, selected, { signal })
      : null;
  signal?.throwIfAborted();
  // The typed capability authenticates each returned owned field. Ordinary
  // get/getAuthenticated retains the same authenticated-content contract.
  const pending = selected.map(async (field) => [
    field,
    packed?.[field] ?? (sha(reference[field]) ? await readLoose(store, reference[field]) : null),
  ]);
  let values;
  try {
    values = await Promise.all(pending);
  } catch (error) {
    await Promise.allSettled(pending);
    throw error;
  }
  signal?.throwIfAborted();
  return Object.fromEntries(values);
}
export async function hasPreparedMetadata(store, reference, fields, { signal } = {}) {
  reference = { ...reference };
  fields = [...fields];
  // Get-only adapters continue the ordinary read path, not resident reuse.
  if (typeof store.has !== "function") return false;
  signal?.throwIfAborted();
  const packed =
    preparedMetadataTuple(reference) && typeof store.readPreparedMetadata === "function"
      ? await store.readPreparedMetadata(reference, fields, { signal })
      : null;
  signal?.throwIfAborted();
  const pending = fields.map(
    (field) => Boolean(packed?.[field]) || (sha(reference[field]) ? store.has(reference[field]) : false),
  );
  let available;
  try {
    available = await Promise.all(pending);
  } catch (error) {
    await Promise.allSettled(pending);
    throw error;
  }
  signal?.throwIfAborted();
  return available.every(Boolean);
}
export async function writePreparedMetadata(store, reference, objects, { signal } = {}) {
  signal?.throwIfAborted();
  reference = { ...reference };
  const fields = preparedMetadataFields.filter((field) => reference[field] != null);
  let captured;
  if (preparedMetadataTuple(reference) && typeof store.writePreparedMetadata === "function") {
    // The host public entry captures/authenticates synchronously before its
    // first await. On unavailability it returns those actual owned bytes for
    // fallback, avoiding another complete copy/hash pass in this adapter.
    const result = await store.writePreparedMetadata(reference, objects, { signal });
    if (result === true) {
      signal?.throwIfAborted();
      return;
    }
    captured = result?.objects;
  }
  if (!captured)
    captured = new Map(
      fields.map((field) => {
        const hash = reference[field],
          bytes = objects.get(hash);
        if (!bytes) throw Error("missing produced prepared metadata");
        return [hash, Buffer.from(bytes)];
      }),
    );
  for (const [hash, bytes] of captured) {
    signal?.throwIfAborted();
    if ((await store.put(bytes)) !== hash) throw Error("prepared metadata identity changed");
  }
  signal?.throwIfAborted();
}
