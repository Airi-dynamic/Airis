import { expandProviderContexts } from "./providers/symbols-provider-contexts.mjs";
export function validateContextSelector(selector) {
  if (
    typeof selector !== "string" ||
    !/^(?:providers|partialProviders):(?:0|[1-9]\d*)(?::[a-z][a-z0-9-]*)?$/.test(selector)
  )
    throw Error("explicit provider slot and optional named variant required");
  return selector;
}
export function selectSemanticContext(configuration, selector) {
  validateContextSelector(selector);
  const [key, index, variant] = selector.split(":");
  const matches = expandProviderContexts(configuration).filter(
    (context) =>
      context.key === key && context.index === Number(index) && context.variant === (variant ?? null),
  );
  if (matches.length !== 1) throw Error("provider context missing or variant must be explicitly selected");
  return matches[0];
}
