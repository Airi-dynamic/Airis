import { canonical, digest } from "../content-identity.mjs";
import { canonical as checkedCanonical, isCertifiedImmutable } from "../../kernel/value-runtime.mjs";

/** Adapt the existing CompilerSession; a recipe includes implementation/toolchain
 * identity, never an executor's worker count or output directory. */
export function compilerQueryStore(session, recipe) {
  const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  const recipes = typeof recipe === "string" ? null : recipe;
  if (!(
    hash(recipe) ||
    (recipes &&
      Object.getPrototypeOf(recipes) === Object.prototype &&
      Object.keys(recipes).length &&
      Object.values(recipes).every(hash))
  ))
    throw Error("query cache requires an authenticated implementation recipe");
  const captured = recipes ? Object.freeze({ ...recipes }) : null;
  return {
    async get(request) {
      const implementation = captured ? captured[request.query] : recipe;
      if (!hash(implementation))
        throw Error("query has no authenticated implementation recipe: " + request.query);
      let computed = false;
      const capture = request.capturedResult;
      let token;
      const result = await session.node(
        "semantic-query",
        1,
        { query: request.query, version: request.version, parameters: request.parameters },
        [implementation, ...request.dependencies.map((dependency) => digest(canonical(dependency)))],
        async () => {
          computed = true;
          if (!capture) return request.compute();
          token = await capture.compute();
          // Older/custom sessions still receive the ordinary business value
          // if they do not implement the optional live capture callback.
          return capture.open(token, request.validate).value;
        },
        {
          verify: request.validate,
          signal: request.signal,
          ...(capture
            ? {
                captureResult: (value, validate) => {
                  const opened = capture.open(token, validate);
                  if (opened.value !== value) throw Error("canonical query capture value mismatch");
                  return opened;
                },
              }
            : {}),
          onCache: (decision) => request.observeCache?.({ ...decision, implementation }),
        },
      );
      return {
        value: result.value,
        digest: result.digest,
        reused: !computed,
        ...(token ? { capture: token } : {}),
      };
    },
  };
}

/** Uncached callers still use the same query contract, not another compiler. */
export const directQueryStore = {
  async get(request) {
    request.observeCache?.({ key: null, implementation: null, status: "miss", reason: "uncached" });
    const value = await request.compute();
    const bytes = checkedCanonical(value);
    return {
      value: isCertifiedImmutable(value) ? value : JSON.parse(bytes),
      digest: digest(bytes),
      reused: false,
    };
  },
};
