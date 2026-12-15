import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contributionStore } from "../../article/catalog/occurrence-contribution-store.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { openUnitPlanStore } from "../../storage/storage-access.mjs";
import {
  nativeContributionTree,
  restoreContributionTree,
  deliveryContent,
} from "./semantic-contributions.mjs";
import { isSemanticPart } from "./semantic-delivery-contract.mjs";
export { contributionNodeAddress } from "../../article/catalog/occurrence-contribution-store.mjs";
const codec = contributionStore({
  nativeContributionTree,
  restoreContributionTree,
  deliveryContent,
  isSemanticPart,
  validMetadata: (value) => value?.version === 2,
  withoutPosition: deliveryContent,
  withPosition: (part, sourcePosition) => ({ ...part, sourcePosition }),
  errorCode: "SEMANTIC_CONTRIBUTION_INVALID",
});
const address = /^[a-f0-9]{64}$/u;
const unavailable = () =>
  Object.assign(Error("invalid packed semantic contributions"), { code: "SEMANTIC_CONTRIBUTION_INVALID" });

export function isContributionReference(reference) {
  if (!codec.isContributionReference(reference)) return false;
  const objects = reference.objects;
  return (
    objects === undefined ||
    (reference.version === 2 &&
      objects?.version === 1 &&
      objects.kind === "unit-plan-catalogue" &&
      typeof objects.identity === "string" &&
      address.test(objects.identity))
  );
}

export async function persistContributions(store, document, work, { objects, signal, force } = {}) {
  const writer = objects
    ? await openUnitPlanStore(store.root, objects, { write: true, signal, headerStore: store })
    : store;
  const reference = await codec.persistContributions(writer, document, work, { signal, force });
  return reference && objects ? { ...reference, objects } : reference;
}

function readObjects(store, objects, signal) {
  return openUnitPlanStore(store.root, objects, { signal, headerStore: store, onObject: store.onPlanObject });
}

export async function readContributions(store, reference, work, { signal } = {}) {
  if (!isContributionReference(reference)) throw unavailable();
  if (!reference.objects) return codec.readContributions(store, reference, work, { signal });

  const { identity } = reference.objects;
  const reader = await readObjects(store, reference.objects, signal);
  const binding = reader.bindingIdentity;
  const file = path.join(store.root, "unit-catalogues", identity + ".sqlite");
  // A full walk can visit tens of thousands of rows. Open one authenticated
  // catalogue snapshot and reuse its statement for the lifetime of the walk.
  const database = new DatabaseSync(file, { readOnly: true, timeout: 0 });
  try {
    database.exec("BEGIN");
    const select = database.prepare("SELECT value FROM unit_plan_objects WHERE hash=?");
    const snapshot = {
      async get(hash) {
        signal?.throwIfAborted();
        const row = select.get(hash);
        if (!row) return null;
        const bytes = Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength);
        if (digest(bytes) !== hash) throw unavailable();
        await store.onPlanObject?.({ identity, hash, bytes });
        return bytes;
      },
    };
    const document = await codec.readContributions(snapshot, reference, work, { signal });
    if (reader.bindingIdentity !== binding) throw unavailable();
    return document;
  } catch (error) {
    if (error.code === "ERR_SQLITE_ERROR" && [11, 26].includes(error.errcode & 255)) throw unavailable();
    throw error;
  } finally {
    database.close();
  }
}

export async function openContributions(store, reference, work, options = {}) {
  if (!isContributionReference(reference)) throw unavailable();
  if (!reference.objects) return codec.openContributions(store, reference, work, options);
  const reader = await readObjects(store, reference.objects, options.signal);
  const binding = reader.bindingIdentity;
  return codec.openContributions(reader, reference, work, {
    ...options,
    async openWriter(signal = options.signal) {
      const writer = await openUnitPlanStore(store.root, reference.objects, {
        write: true,
        signal,
        headerStore: store,
      });
      if (writer.bindingIdentity !== binding) throw unavailable();
      return writer;
    },
  });
}
