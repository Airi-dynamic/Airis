let frozenParent, frozenRoot;
export function initialize({ parentURL }) {
  frozenParent = parentURL;
  frozenRoot = new URL("../", parentURL).href;
}
export function resolve(specifier, context, nextResolve) {
  if (
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !/^[a-z][a-z0-9+.-]*:/iu.test(specifier) &&
    context.parentURL &&
    !context.parentURL.startsWith(frozenRoot)
  )
    return nextResolve(specifier, { ...context, parentURL: frozenParent });
  return nextResolve(specifier, context);
}
