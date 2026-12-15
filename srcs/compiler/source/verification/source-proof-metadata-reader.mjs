import path from "node:path";
import { canonical } from "../../storage/content-identity.mjs";
import { captureCanonical } from "../../kernel/value-runtime.mjs";
import {
  authenticateStoredSourceMetadata,
  isSourceMetadataReference,
  readCompileSourceMetadata,
} from "../metadata/source-metadata-reference.mjs";
import { createSourceProofReadSession } from "./source-proof-storage.mjs";

/** One document owner retains one native immutable graph. Every request still
 * authenticates its current proof head and complete reachable storage DAG.
 * Prose can change that head while leaving the real metadata subtree equal. */
export function createSourceProofMetadataReader({ store } = {}) {
  let current,
    revision = 0;
  return {
    clear() {
      current = undefined;
      revision++;
    },
    async read(reference, { signal, onWork } = {}) {
      const request = ++revision;
      signal?.throwIfAborted();
      const modern = isSourceMetadataReference(reference);
      let identity, value;
      const previous = current;
      if (modern) {
        if (!store) throw TypeError("source metadata owner requires its captured CAS");
        identity = canonical([store.root, reference]);
        const options = { sourceHash: reference.sourceHash, onWork };
        // A fresh projection authenticates the complete closure while decoding
        // it. A retained value still needs to prove the current closure exists.
        if (previous?.identity === identity)
          await authenticateStoredSourceMetadata(store, reference, options);
        else value = await readCompileSourceMetadata(store, reference, options);
      } else {
        const session = createSourceProofReadSession(),
          root = await session.reference(reference);
        identity = canonical([path.join(path.dirname(reference.file), "results"), root]);
        if (previous?.identity !== identity) value = await session.metadata(reference);
      }
      signal?.throwIfAborted();
      if (previous?.identity === identity) {
        onWork?.({ sourceMetadataNativeAuthenticated: 1, sourceMetadataNativeHits: 1 });
        return previous.value;
      }
      value = captureCanonical(value);
      if (revision === request) current = { identity, value };
      onWork?.({ sourceMetadataNativeAuthenticated: 1, sourceMetadataNativeDecoded: 1 });
      return value;
    },
  };
}
