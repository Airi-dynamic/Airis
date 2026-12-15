/** A host may schedule graph reads, never supply decoded values or native
 * certificates. The semantic caller owns reading, validation and completion. */
let provider;
export function installPersistentGraphProvider(value) {
  if (provider && provider !== value) throw Error("persistent graph provider already installed");
  provider = value;
}
export function visitPersistentGraph(roots, options) {
  if (!provider)
    throw Error("persistent graph provider is not installed; initialize the host storage adapter");
  return provider.visit(roots, options);
}
