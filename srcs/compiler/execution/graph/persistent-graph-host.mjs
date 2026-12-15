import { installPersistentGraphProvider } from "./persistent-graph-access.mjs";
import { mapBoundedIO } from "../resources/bounded-io.mjs";
import { ioConcurrency } from "../execution-access.mjs";

/** Finish each bounded IO frontier before admitting its children. No lane is
 * held while descendants wait, and only active lanes allocate promises. */
async function visit(roots, { key, read, signal }) {
  const seen = new Set();
  const admit = (values) =>
    values.filter((value) => {
      const identity = key(value);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  let frontier = admit(roots);
  while (frontier.length) {
    signal?.throwIfAborted();
    const next = await mapBoundedIO(frontier, ioConcurrency(frontier.length), read, { signal });
    frontier = admit(next.flat());
  }
  signal?.throwIfAborted();
}
installPersistentGraphProvider(Object.freeze({ visit }));
