/** Normal host bootstrap; all proof callers share the existing containers. */
import { ImmutableProofStore } from "./immutable-proof-store.mjs";
import { PackedProofStore } from "./packed-proof-store.mjs";
import { acquireReader, acquireMaintenance } from "../cache/storage-lifecycle.mjs";
import { installProofStorageProvider } from "./proof-storage-access.mjs";
installProofStorageProvider(
  Object.freeze({ ImmutableProofStore, PackedProofStore, acquireReader, acquireMaintenance }),
);
