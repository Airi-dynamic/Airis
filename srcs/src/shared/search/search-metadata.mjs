/** Actual renderer metadata only: no path inference from prose or labels. */
export function searchMetadata(node, attr) {
  let kind = "prose",
    source = "",
    role = "";
  for (let current = node; current; current = current.parentNode) {
    const classes = (attr(current, "class") ?? "").split(/\s+/);
    const symbol = attr(current, "data-symbol-role");
    if (!role && (symbol === "primary" || symbol === "secondary")) role = symbol;
    if (!role && classes.includes("structured-section")) role = "heading";
    if (role === "primary" && classes.includes("source-context")) role = "context-primary";
    if (current.tagName?.toLowerCase() === "pre") kind = "code";
    if (kind !== "code" && classes.includes("custom-block")) kind = "dsl";
    if (!source && classes.includes("source-context")) source = attr(current, "data-source") ?? "";
  }
  return { kind, ...(source ? { source } : {}), ...(role ? { role } : {}) };
}
