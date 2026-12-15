/** Proof containers and leases are host capabilities. Semantic recipes never
 * import SQLite layout, retention, maintenance or resource admission policy. */
let provider;
export function installProofStorageProvider(value) {
  if (provider && provider !== value) throw Error("proof storage provider already installed");
  provider = value;
}
const current = () => {
  if (!provider) throw Error("proof storage provider is not installed; initialize the host storage adapter");
  return provider;
};
export class ImmutableProofStore {
  constructor(...args) {
    return new (current().ImmutableProofStore)(...args);
  }
}
export class PackedProofStore {
  constructor(...args) {
    return new (current().PackedProofStore)(...args);
  }
}
export const acquireReader = (...args) => current().acquireReader(...args);
export const acquireMaintenance = (...args) => current().acquireMaintenance(...args);
