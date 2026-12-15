import { consumeLogicalDocumentSource as consumeSource } from "./logical-document-source-access.mjs";
import { withLogicalSourceContributions } from "./logical-source-contributions.mjs";
import { documentOriginOf } from "../../document/input/document-origin.mjs";
import { captureLogicalNativeSource } from "./logical-native-source-capture.mjs";
import { prepareNativeSourceProduct } from "./logical-native-source-producer.mjs";
import { withNativeSourceView } from "./logical-native-source-view.mjs";

export function withLogicalDocumentSource(compiled, options, operation) {
  return withSourceProduct(
    (settings, consume) => withLogicalSourceContributions(compiled, settings, consume),
    options,
    operation,
    () => documentOriginOf(compiled, compiled.semanticDocument),
  );
}
async function withSourceProduct(prepare, options, operation, origin = () => null) {
  if (!options.nativeSource)
    return captureLogicalNativeSource(
      (consume) => prepare(options, consume),
      options,
      (access) => consumeSource(access, operation),
    );
  const currentOrigin = origin(),
    reference = await prepareNativeSourceProduct(prepare, options);
  return withNativeSourceView(
    {
      store: options.store,
      reference,
      origin: currentOrigin,
      placement: options.placeContribution?.nativePlacement,
      signal: options.signal,
    },
    (access) => consumeSource(access, operation),
  );
}

export { logicalDocumentSource, legacyLogicalDocumentSource } from "./logical-document-source-access.mjs";
