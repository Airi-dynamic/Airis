/** A received RPC result is not persistence authority for an unhealthy server.
 * Keep native errors fatal; health checks supplement, never replace input seals. */
export function assertLspHealth(language, errors, stage = "query capture") {
  if (!Array.isArray(errors)) throw Error("invalid LSP health evidence");
  if (errors.length)
    throw Error(`${language}: workspace analysis failed during ${stage}: ${errors.join("; ")}`);
}
export function healthyLspSeal(beforeSave, assertHealth) {
  if (typeof beforeSave !== "function" || typeof assertHealth !== "function")
    throw Error("invalid LSP health seal");
  return async (options) => {
    assertHealth();
    await beforeSave(options);
    // Notifications may arrive while asynchronous input hashing runs.
    assertHealth();
  };
}
