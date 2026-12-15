import { deserialize } from "node:v8";
import { immutable } from "../../kernel/value-runtime.mjs";
import { searchFoldDependenciesValid } from "../../../src/shared/search/search-projection.mjs";
const certificates = new WeakMap();
export const nativeSearchUnitFacts = (value, proof) =>
  Boolean(value && proof && certificates.get(value) === proof);
export async function readSearchUnitFacts(store, reference) {
  const bytes = await store.get(reference.body);
  if (!bytes) throw Error("missing or corrupt search unit facts");
  const facts = deserialize(bytes),
    value = facts?.value;
  if (
    ![1, 2].includes(facts?.version) ||
    facts.kind !== "region-search-facts" ||
    !value?.closedMarkup ||
    !Number.isSafeInteger(value.htmlUnits) ||
    value.htmlUnits < 0 ||
    !value.root?.sourceCodeLocation?.endTag ||
    !Array.isArray(value.owners) ||
    !Array.isArray(value.events) ||
    (facts.version === 2 &&
      value.events.some((event) => event.kind === "segment" && !searchFoldDependenciesValid(event.folds))) ||
    !Array.isArray(facts.palette) ||
    !/^[a-f0-9]{64}$/u.test(facts.digest) ||
    !Number.isSafeInteger(facts.shardCount) ||
    facts.shardCount < 0 ||
    !Array.isArray(facts.collisionIds) ||
    facts.collisionIds.some((id) => typeof id !== "string")
  )
    throw Error("invalid search unit facts");
  immutable(facts);
  const proof = Object.freeze({ collisionIds: facts.collisionIds, evidence: facts.evidence });
  certificates.set(value, proof);
  return Object.freeze({
    ...facts,
    factsReference: Object.freeze({ ...reference }),
    factsBytes: bytes.length,
    htmlUnits: value.htmlUnits,
    searchOnly: proof,
  });
}
