/** Generated structures opt in with their native logical ranges. Authored
 * layout containers and unmigrated components retain the existing adapter. */
export function logicalNativeTextPolicy(tag, attribute, attributeNames = [], structure = null) {
  const diagram = structure === "diagram" || attribute("data-diagram") != null;
  if (tag === "output" && attribute("data-dg-scale") != null) return "ignore";
  const classes = (attribute("class") ?? "").split(/\s+/u),
    metadataText = classes.some((name) =>
      ["section-secondary-preview", "section-identity-label", "ctx-symbol-label"].includes(name),
    ),
    nativeTask =
      structure === "list" &&
      tag === "input" &&
      attribute("data-native-task") != null &&
      attribute("type") === "checkbox" &&
      attribute("disabled") != null;
  if (
    (["style", "link", "form", "input", "select", "textarea", "output"].includes(tag) && !nativeTask) ||
    attribute("autofocus") != null ||
    attributeNames.some((name) => /^on/iu.test(name)) ||
    (tag === "script" &&
      !["application/json", "application/ld+json", "text/plain"].includes(
        (attribute("type") ?? "").toLowerCase().split(";")[0].trim(),
      ))
  )
    return "component";
  if (
    ["script", "template", "noscript", "button", "input", "select", "textarea", "output"].includes(tag) ||
    (attribute("data-search-ignore") != null && !metadataText) ||
    attribute("data-search-copy") != null ||
    (tag === "svg" && attribute("aria-hidden") === "true")
  )
    return "ignore";
  // Generated diagram members expose their original native text/annotation
  // records. SVG remains paint-only; other embedded components still require
  // their own adapter instead of inheriting this capability.
  if (diagram && !["svg", "canvas", "video", "audio", "iframe", "object", "embed", "table"].includes(tag))
    return "text";
  if ((tag === "ul" || tag === "ol") && classes.includes("ctx-collection-list")) return "text";
  if (
    ["filetree", "list", "bytelayout", "timeline", "matrix"].includes(structure) &&
    !["svg", "canvas", "video", "audio", "iframe", "object", "embed", "table"].includes(tag)
  )
    return "text";
  if (
    ["svg", "canvas", "video", "audio", "iframe", "object", "embed", "table", "ul", "ol", "dl"].includes(
      tag,
    ) ||
    (tag === "div" && !classes.some((name) => /^(?:ctx|section|source|reader|code|airi)-/u.test(name))) ||
    ["data-chain", "data-diagram", "data-review-diff"].some((name) => attribute(name) != null) ||
    (classes.includes("custom-block") &&
      !classes.some((name) => ["source-context", "section-context"].includes(name)))
  )
    return "component";
  return "text";
}
