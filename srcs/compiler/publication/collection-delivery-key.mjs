import { keyOf } from "../storage/content-identity.mjs";

/** A collection consumes these producer recipes and browser bindings. The host
 * inventory remains freeze evidence; scheduler, CLI packaging and unrelated
 * portal programs are not inputs of this delivery. Document and resource
 * refinements keep their own precise identities below this planning boundary. */
export function collectionDeliveryKey(input) {
  return keyOf("collection-delivery/1", ...Object.values(collectionDeliveryInputs(input)));
}
export function collectionDeliveryInputs({
  document,
  renderer,
  styles,
  styleInputs,
  clients,
  minimapRuntime,
  titles,
  authoredCode,
  navigation,
  readerNavigation,
  navigationDelivery,
  search,
  config,
}) {
  return {
    document,
    renderer,
    styles,
    styleInputs,
    clients,
    minimapRuntime,
    titles,
    authoredCode,
    navigation,
    readerNavigation,
    navigationDelivery,
    search,
    config,
  };
}
