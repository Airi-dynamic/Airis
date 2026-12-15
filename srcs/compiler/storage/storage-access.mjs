/** Storage capability consumed by semantic producers. Hosts install the real
 * filesystem adapter before running work; kernels have no dependency on its
 * lookup layout, write queues, disk maintenance or resource scheduling. */
let provider;
export function installStorageProvider(value) {
  if (provider && provider !== value) throw Error("storage provider already installed");
  provider = value;
}
const current = () => {
  if (!provider) throw Error("storage provider is not installed; initialize the host storage adapter");
  return provider;
};
export class ContentStore {
  constructor(...args) {
    return new (current().ContentStore)(...args);
  }
}
export class CompilerSession {
  constructor(...args) {
    return new (current().CompilerSession)(...args);
  }
}
export const atomicWrite = (...args) => current().atomicWrite(...args);
export const openUnitPlanStore = (...args) => current().openUnitPlanStore(...args);
