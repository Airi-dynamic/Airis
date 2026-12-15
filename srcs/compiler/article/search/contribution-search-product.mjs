import path from "node:path";
import { SEARCH_PROJECTION_VERSION } from "../../../src/shared/search/search-projection.mjs";
import { compactSearchBlock } from "../../search/projection/page-search-record.mjs";
import { saveSearchProjection, SECTION_TABLE } from "../../search/projection/search-projection.mjs";
import { storeSearchSeedRows } from "../../search/seed/native-search-seed-store.mjs";
import { storeLogicalRangeEntries } from "../../logical/storage/logical-range-store.mjs";

/** The caller supplies one completed, placed contribution. Local section and
 * row order stay intact; page/source composition only references this product. */
export async function storeContributionSearch({ store, projection, relative, title, includeInSite, signal }) {
  const snapshot = {
      v: 2,
      projection: SEARCH_PROJECTION_VERSION,
      sections: projection.sections,
      b: projection.b,
    },
    stored = await saveSearchProjection(
      store,
      {
        format: SECTION_TABLE,
        relative,
        n: /^(\d{2})-/u.exec(path.posix.basename(relative))?.[1] ?? null,
        t: title,
        includeInSite,
        metadataOk: true,
        sections: snapshot.sections,
        blocks: snapshot.b.map(compactSearchBlock),
      },
      relative,
      { encoding: "tree", signal },
    ),
    publicSeed = await storeSearchSeedRows({ store, projection: snapshot, signal }),
    seed = publicSeed
      ? {
          body: publicSeed.body,
          file: publicSeed.file,
          bytes: publicSeed.bytes,
          encoding: publicSeed.encoding,
        }
      : { inline: snapshot };
  return {
    seed,
    projection: stored,
    outputs: await storeLogicalRangeEntries(store, publicSeed?.outputs ?? [], signal),
  };
}
