export const MINIMAP_PUBLICATION_ATTRIBUTES = Object.freeze([
  "data-page-runtime",
  "data-page-current",
  "data-page-version",
]);
// Older profiles recorded the backdrop's opacity and the reading animation
// switch. The backdrop is outside the capture; minimap animation is disabled.
export const MASCOT_OPACITY_PROPERTY = "--mascot-opacity";
export const DSL_AMBIENT_ATTRIBUTE = "data-dsl-ambient";
/** Absence is part of the proof too: adding a CSS-consumed attribute changes
 * the native environment even if it was absent when the pixels were built. */
export function minimapPublicationIdentity(names, bindings) {
  if (!Array.isArray(bindings) || bindings.length !== 2) return null;
  return JSON.stringify(names.map((name) => [name, bindings[0][name] ?? null, bindings[1][name] ?? null]));
}

/** A captured profile declares which compiler bindings its actual styles
 * read. Other bindings place the same pixels in another delivered page. */
export function minimapPublicationEnvironment(value, names) {
  if (typeof value !== "string") return value;
  const omitted = new Set([DSL_AMBIENT_ATTRIBUTE]);
  if (Array.isArray(names))
    for (const name of MINIMAP_PUBLICATION_ATTRIBUTES) if (!names.includes(name)) omitted.add(name);
  return JSON.stringify(
    JSON.parse(value).map((identity) =>
      identity.flatMap((part, index) => {
        if (index === 4 && Array.isArray(part))
          return [part.filter(([name]) => name !== MASCOT_OPACITY_PROPERTY)];
        if (!part || Array.isArray(part) || typeof part !== "object" || !Array.isArray(part.attributes))
          return [part];
        const attributes = part.attributes.filter(([name]) => !omitted.has(name));
        return attributes.length || part.classes?.length ? [{ ...part, attributes }] : [];
      }),
    ),
  );
}
