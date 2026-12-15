/** Optional host recovery capability. The navigation codec does not depend on
 * the retained-delivery catalog, packing implementation or worker transport. */
let provider;
export function installNavigationRecoveryProvider(value) {
  if (typeof value !== "function" || (provider && provider !== value))
    throw Error("navigation recovery provider already installed or invalid");
  provider = value;
}
export async function recoverNavigationObject(cache, hash) {
  return provider ? provider(cache, hash) : null;
}
