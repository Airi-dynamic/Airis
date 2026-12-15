/** Shared admission for pure parser models. Presentation stays outside this
 * closure so each dialect can authenticate just its own implementation. */
export function domainExtension(
  name,
  parse,
  validate,
  { version = 1, canonicalModel = false, prepare = (value) => value } = {},
) {
  return Object.freeze({
    name,
    version,
    parse(input) {
      const parsed =
        name === "context" && input.review !== null
          ? input.review
          : name === "context"
            ? parse(input.body, [], input.sourceBinding ? { sourceBinding: input.sourceBinding } : {})
            : parse(input.body, input.meta);
      const model = prepare(parsed);
      validate(model);
      return canonicalModel ? model : JSON.parse(JSON.stringify(model));
    },
    validate(value) {
      try {
        return validate(value) === value;
      } catch {
        return false;
      }
    },
  });
}
