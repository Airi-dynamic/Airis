import { logicalRangeRefValid } from "../logical/logical-range.mjs";
import { SEARCH_SEED_TREE_ENCODING, seedTreeFile } from "./search-seed-tree.mjs";

export const SEARCH_SEED_COMPOSITION_ENCODING = "search-seed-composition-v1";
export const SEARCH_SEED_COMPOSITION_V2_ENCODING = "search-seed-composition-v2";
export const isSeedCompositionEncoding = (encoding) =>
  encoding === SEARCH_SEED_COMPOSITION_ENCODING || encoding === SEARCH_SEED_COMPOSITION_V2_ENCODING;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const invalid = () => Error("invalid composed search seed");

/** The displayed source sequence owns order and record count. Each source
 * retains its original section table, leaf coordinates and authenticated seed. */
export function checkSeedComposition(header, encoding) {
  if (
    ![1, 2].includes(header?.version) ||
    (encoding !== undefined &&
      encoding !==
        (header.version === 1 ? SEARCH_SEED_COMPOSITION_ENCODING : SEARCH_SEED_COMPOSITION_V2_ENCODING)) ||
    header.kind !== "page-search-seed-composition" ||
    !logicalRangeRefValid(header.sources) ||
    !header.sources.count ||
    !natural(header.count) ||
    !header.count ||
    header.sources.extent !== header.count
  )
    throw invalid();
  return header;
}

export function checkSeedCompositionSource(source, version = 2) {
  const seed = source?.seed;
  if (
    typeof source?.source !== "string" ||
    !source.source ||
    !natural(source.count) ||
    !source.count ||
    !(
      seed?.encoding === SEARCH_SEED_TREE_ENCODING ||
      (version === 2 && isSeedCompositionEncoding(seed?.encoding))
    ) ||
    seed.file !== seedTreeFile(seed.body) ||
    !natural(seed.bytes) ||
    !seed.bytes
  )
    throw invalid();
  return source;
}
