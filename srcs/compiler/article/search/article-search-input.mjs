import { canonical, digest } from "../../storage/content-identity.mjs";
import { nativeUnitDelivery } from "../units/unit-delivery-reader.mjs";
import { nativeSearchUnitFacts } from "../../search/projection/search-unit-facts.mjs";
import {
  isSearchOwnerScope,
  isGeneratedSearchOwnerId,
  scopedSearchOwnerId,
  scopedSearchSegmentId,
} from "../../../src/shared/search/search-owner-id.mjs";
// Common native syntax occurrences are ASCII and have an injective compact
// spelling. Other well-formed strings use UTF-8; lone surrogates use UTF-16.
// Branch tags and the local contribution suffix make the whole codec injective.
export const searchOccurrenceScope = (occurrence, local) => {
  const encoded = /^b[0-9a-z]+:(?:0|[1-9][0-9]*)$/u.test(occurrence)
    ? "n" + occurrence.replace(":", "_")
    : occurrence.isWellFormed()
      ? "u" + Buffer.from(occurrence, "utf8").toString("base64url")
      : "w" + Buffer.from(occurrence, "utf16le").toString("base64url");
  return encoded + (local ? ".c" + local : "");
};
export function searchScopeForUnit(unit, slots) {
  const native =
    nativeUnitDelivery(unit.value, unit.delivery) || nativeSearchUnitFacts(unit.value, unit.searchOnly);
  if (!native || typeof unit.occurrence !== "string" || !unit.occurrence) return null;
  const local = slots.get(unit.occurrence) ?? 0;
  slots.set(unit.occurrence, local + 1);
  return searchOccurrenceScope(unit.occurrence, local);
}
export function articleSearchUnitInput(unit, scope) {
  if (!scope) return null;
  const facts = unit.reference?.facts ?? unit.factsReference?.body;
  if (typeof facts !== "string") return null;
  return Object.freeze({
    scope,
    htmlUnits: unit.htmlUnits,
    key: digest(
      canonical([
        scope,
        facts,
        unit.reference?.digest ?? unit.digest,
        unit.reference?.analysisKey ?? null,
        unit.reference?.delivery ?? null,
        unit.htmlUnits,
      ]),
    ),
  });
}
export const articleSearchCollisionKey = (ids) => digest(canonical([...ids].sort()));

/** A directory preserves the actual native contribution scope, not a scope
 * inferred from text or the page ordinal. A closed plain paragraph has exactly
 * owner zero and event zero. Its text can change without renumbering either;
 * the caller still proves closed markup, unchanged placement and occurrence. */
export function scopedParagraphSearchIdentity(row) {
  if (!isSearchOwnerScope(row?.searchScope) || row.search?.length !== 1) return null;
  const record = row.search[0],
    owner = scopedSearchOwnerId(row.searchScope, 0);
  if (
    record.id !== scopedSearchSegmentId(row.searchScope, 0) ||
    !(record.o === owner || (record.o?.startsWith(owner + ".x") && isGeneratedSearchOwnerId(record.o)))
  )
    return null;
  return record.id;
}
