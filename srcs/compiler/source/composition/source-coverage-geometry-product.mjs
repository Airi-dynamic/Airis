import { logicalOutputsAvailable } from "../../logical/storage/logical-output-entries.mjs";
import { sourceCoverageGeometry } from "./source-coverage-geometry.mjs";
import { LogicalOutputCatalog } from "../../logical/storage/logical-output-catalog.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";

/** One completed intersection, shared by fresh development hosts consuming the
 * same accepted geometry and coverage roots. The ordinary compiler node owns
 * its lookup and its paged output catalogue; partial frontiers are never saved. */
export async function storeSourceCoverageGeometry({
  session,
  implementation,
  geometry,
  coverage,
  read,
  signal,
  onProgress,
  onCache,
}) {
  const store = session.store;
  return session.node(
    "source-coverage-geometry",
    1,
    { geometry, coverage },
    [implementation],
    async () => {
      const catalog = await LogicalOutputCatalog.open(store, signal),
        pending = new Map();
      let bytes = 0;
      const drain = async (force = false) => {
        if (!force && pending.size < 1024 && bytes < 1024 ** 2) return;
        await publishContentBatch(store, pending, signal);
        pending.clear();
        bytes = 0;
      };
      try {
        const value = await sourceCoverageGeometry({
          store,
          geometry,
          coverage,
          read,
          signal,
          onProgress,
          emit: (payload, hash) => {
            const file = logicalAddressFile(hash);
            if (!pending.has(hash)) bytes += payload.length;
            pending.set(hash, payload);
            catalog.includeOutput(file, hash);
            return file;
          },
          drain,
        });
        await drain(true);
        return { coverageGeometry: value, outputs: await catalog.finish() };
      } finally {
        await catalog.dispose();
      }
    },
    {
      signal,
      onCache,
      verify: (value) =>
        value?.coverageGeometry?.base === geometry.digest &&
        value.coverageGeometry.mask === coverage.digest &&
        logicalRangeRefValid(value.coverageGeometry.root) &&
        value.coverageGeometry.root.count === geometry.count &&
        logicalRangeRefValid(value.outputs),
      restore: async (value) => {
        return logicalOutputsAvailable(store, value.outputs, signal);
      },
    },
  );
}
