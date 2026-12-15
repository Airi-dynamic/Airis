/** A component owns one native formatting/interaction context. Text support
 * is independent: a local native copy never disables the document window. */
export function logicalPresentation(tag, attribute) {
  const classes = (attribute("class") ?? "").split(/\s+/u);
  if (attribute("data-diagram") != null) return { mount: "component", renderer: "diagram", text: "ranges" };
  if (
    ["data-section-body", "data-context-body"].some((name) => attribute(name) != null) ||
    classes.some((name) => ["source-context", "section-context"].includes(name))
  )
    return { mount: "range", text: "ranges" };
  if (
    classes.includes("custom-block") ||
    ["data-figure", "data-chain", "data-gantt", "data-review-diff"].some((name) => attribute(name) != null) ||
    ["table", "svg", "canvas", "video", "audio", "iframe", "object", "embed", "form", "figure"].includes(
      tag,
    ) ||
    (tag === "div" && !classes.some((name) => /^(?:ctx|section|source|reader|code|airi)-/u.test(name)))
  )
    return { mount: "component", renderer: "native", text: "native" };
  return null;
}

/** Older generations advertised only the all-text fast path. */
export function hasLogicalPresentationText(manifest) {
  return manifest?.presentationText === 1 || manifest?.nativeText === 1;
}
