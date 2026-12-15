import { isLocalWebIdentity, localWebToken } from "../../compiler/kernel/web-identity.ts";
import { find, html, svg } from "property-information";
import { htmlOutput } from "../../src/shared/wire/web-output.mjs";
export { htmlOutput } from "../../src/shared/wire/web-output.mjs";

/** JSON data is a raw-text HTML boundary, never executable source or arbitrary
 * caller HTML. Escaping '<' prevents an embedded closing script delimiter. */
export function jsonDataOutput(value, properties = {}, out = htmlOutput) {
  if (Object.hasOwn(properties, "type")) throw Error("JSON script type is fixed");
  const json = JSON.stringify(value).replaceAll("<", "\\u003c");
  const attributes = { type: "application/json", ...properties };
  if (out === htmlOutput) return out.element("script", attributes, [json]);
  if (out !== hastOutput) throw Error("unsupported JSON output encoding");
  return out.element("script", attributes, [out.text(json)]);
}
/** Canonical HAST property names use the same schema as HTML5 consumers. */
export const hastOutput = Object.freeze({
  text: (value) => ({ type: "text", value: String(value) }),
  join: (parts) =>
    parts.flat(Infinity).filter((part) => part !== null && part !== undefined && part !== false),
  element(tagName, attributes = {}, children = []) {
    const localWebReferences = [];
    const properties = Object.fromEntries(
      Object.entries(attributes)
        .filter(([, value]) => value !== null && value !== undefined && value !== false)
        .map(([key, value]) => {
          const info = find(html, key);
          const schema = info.defined ? info : find(svg, key);
          if (isLocalWebIdentity(value)) {
            localWebReferences.push({ property: schema.property, identity: { ...value } });
            value = localWebToken(value);
          }
          return [
            schema.property,
            schema.spaceSeparated
              ? String(value).split(/\s+/u)
              : value === true && !schema.boolean
                ? ""
                : value,
          ];
        }),
    );
    return {
      type: "element",
      tagName,
      properties,
      children: hastOutput.join(children),
      ...(localWebReferences.length ? { data: { localWebReferences } } : {}),
    };
  },
});
