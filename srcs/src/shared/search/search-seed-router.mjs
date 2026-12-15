import { portableIndexCodec } from "./index-codec.mjs";
import { logicalAddressIndexValid } from "../logical/logical-addresses.mjs";
import { logicalRangeRefValid } from "../logical/logical-range.mjs";
import { grams, queryGrams } from "./search-core.mjs";
import { checkSeedTree, checkSeedTreeReference } from "./search-seed-tree.mjs";

export const searchRouteKey = (mode, text) => portableIndexCodec.keyOf("page-search-route/1", mode, text);
export function searchRouteGrams(text, caseSensitive) {
  if (!caseSensitive) return queryGrams(text).map((gram) => searchRouteKey("fold", gram));
  const values = [...grams(text.normalize("NFC"))];
  const selected =
    values.length <= 8
      ? values
      : Array.from({ length: 8 }, (_, i) => values[Math.round((i * (values.length - 1)) / 7)]);
  return selected.map((gram) =>
    /^[\x00-\x7f]*$/u.test(gram)
      ? searchRouteKey("fold", gram.toLowerCase())
      : searchRouteKey("literal", gram),
  );
}
export function checkSearchSeedRouter(router) {
  if (
    router?.version !== 1 ||
    !logicalAddressIndexValid(router.terms) ||
    !logicalRangeRefValid(router.leaves)
  )
    throw Error("invalid page search router");
  return router;
}
export function checkSearchSeedCandidate(value) {
  checkSeedTree(value?.header);
  checkSeedTreeReference(value?.ref);
  if (
    value.ref.height !== 0 ||
    !Number.isSafeInteger(value.from) ||
    value.from < 0 ||
    value.from + value.ref.count > value.header.count
  )
    throw Error("invalid page search candidate");
  return value;
}
