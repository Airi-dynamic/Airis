import { keyOf } from "../../storage/content-identity.mjs";
import { minimapResourcesPresent } from "../delivery/minimap-resource-membership.mjs";
import { minimapCacheInputs, minimapResourceCssFacts } from "../delivery/minimap-cache-inputs.mjs";
import { MINIMAP_PUBLICATION_ATTRIBUTES } from "../../../src/shared/minimap/minimap-publication-inputs.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const demand = /(<script(?=[\s>])(?:"[^"]*"|'[^']*'|[^'">])*>)([\s\S]*?)(<\/script\s*>)/giu;
const attributes = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
const fixed = "0".repeat(64);
const fields = ["key", "implementation", "installer"];
/** Cache identity only: the actual browser receives the exact captured source.
 * These producer hashes have no visual consumer in the injected build runtime.
 * Preserve tags, attributes, nonempty text and all other request fields. */
export function nativeMinimapSourceProfileInput(source, css, { profile, environment, sourceCss }) {
  let input = source.replace(demand, (whole, open, text, close) => {
    const ids = [...open.slice(7, -1).matchAll(attributes)].filter(
      (match) => match[1].toLowerCase() === "id",
    );
    if (ids.length !== 1 || (ids[0][2] ?? ids[0][3] ?? ids[0][4]) !== "reading-native-demand") return whole;
    const counts = new Map(fields.map((name) => [name, 0]));
    let value;
    try {
      value = JSON.parse(text, (name, value) => {
        if (counts.has(name)) counts.set(name, counts.get(name) + 1);
        return value;
      });
    } catch {
      return whole;
    }
    if (value?.version !== 1 || !fields.every((name) => hash(value[name]) && counts.get(name) === 1))
      return whole;
    let normalized = text;
    for (const name of fields) {
      const pattern = new RegExp('("' + name + '"\\s*:\\s*")' + value[name] + '(")', "gu");
      // Ambiguous/escaped fields retain exact identity instead of guessing.
      if ([...text.matchAll(pattern)].length !== 1) return whole;
      normalized = normalized.replace(pattern, (_match, before, after) => before + fixed + after);
    }
    return open + normalized + close;
  });
  // The real capture surface has already loaded this source and measured its
  // current environment. Project only bindings unused by the complete reader,
  // fragment-local styles and inherited root styles, using the leaf oracle.
  // Cached rows/geometry never supply the profile published for this page.
  const used = new Set(
    typeof sourceCss === "string"
      ? minimapCacheInputs(css + "\n" + sourceCss).publicationAttributes(
          minimapResourceCssFacts({ html: source }),
          profile,
          environment,
        )
      : MINIMAP_PUBLICATION_ATTRIBUTES,
  );
  const omitted = new Set(MINIMAP_PUBLICATION_ATTRIBUTES.filter((name) => !used.has(name)));
  if (omitted.size)
    input = input.replace(
      /^(\s*(?:<!doctype\s+html\s*>\s*)?)(<html(?=[\s>])(?:"[^"]*"|'[^']*'|[^'">])*>)/iu,
      (_whole, prefix, tag) =>
        prefix +
        tag.slice(0, 5) +
        tag
          .slice(5, -1)
          .replace(attributes, (whole, name, double, single) =>
            omitted.has(name.toLowerCase()) && (double !== undefined || single !== undefined)
              ? whole.replace(
                  /(=\s*)(["'])([\s\S]*)\2$/u,
                  (_whole, before, quote) => before + quote + fixed + quote,
                )
              : whole,
          ) +
        ">",
    );
  return keyOf(input);
}

export function validNativeMinimapSourceProfile(value, count) {
  return Boolean(
    value?.version === 2 &&
    Array.isArray(value.rows) &&
    value.rows.length === count &&
    value.rows.every((row) => hash(row?.digest) && row.file === "reading-map/" + row.digest + ".bin") &&
    Array.isArray(value.geometry) &&
    value.geometry.length === count &&
    Array.isArray(value.slots) &&
    Array.isArray(value.descriptionKeys) &&
    value.descriptionKeys.every(hash),
  );
}
/** Authenticate the flat payload membership, without reopening per-row proof
 * and layout node graphs. Missing bodies re-enter the ordinary block producer. */
export async function nativeMinimapSourceProfilePresent(store, value, signal) {
  return minimapResourcesPresent(store, [...new Set(value.rows.map((row) => row.digest))], signal);
}
