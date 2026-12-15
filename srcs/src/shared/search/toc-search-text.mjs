import { tocSourceLocations } from "../source/source-location-summary.mjs";

/** One text projection for the compiler's parsed HTML and the reader's DOM.
 * Inline symbol spans join directly; displayed field gaps become spaces. */
export function tocSearchText(anchor, details, tree, hidden = []) {
  const fields = new Set([
    "toc-section-title",
    "toc-section-summary",
    "toc-section-symbols",
    "toc-section-file",
    "toc-section-line",
  ]);
  const visit = (node) => {
    const value = tree.text(node);
    if (value !== null) return value;
    const classes = (tree.attribute(node, "class") ?? "").split(/\s+/u);
    if (
      (tree.attribute(node, "hidden") !== undefined && !classes.includes("toc-details")) ||
      tree.attribute(node, "data-search-ignore") !== undefined ||
      hidden.some((name) => classes.includes(name))
    )
      return "";
    const text = tree.children(node).map(visit).join("");
    return tree.tag(node) === "code" || classes.some((name) => fields.has(name)) ? ` ${text} ` : text;
  };
  return anchor ? (visit(anchor) + " " + (details ? visit(details) : "")).replace(/\s+/gu, " ").trim() : "";
}

/** Read authored fields from the serialized row, regardless of presentation mode. */
export function tocSearchFields(item, tree) {
  const values = { title: new Set(), file: new Set(), primary: new Set(), secondary: new Set() };
  if (!item) return { title: [], file: [], primary: [], secondary: [] };
  const plain = (node) => tree.text(node) ?? tree.children(node).map(plain).join("");
  const add = (field, value) => {
    const text = value.replace(/\s+/gu, " ").trim();
    if (text) values[field].add(text);
  };
  const visit = (node, role) => {
    if (tree.text(node) !== null) return;
    const classes = (tree.attribute(node, "class") ?? "").split(/\s+/u);
    if (classes.includes("toc-section-topic") || classes.includes("toc-section-number")) {
      add("title", plain(node));
      return;
    }
    if (classes.includes("toc-section-file")) {
      add("file", plain(node));
      return;
    }
    if (classes.includes("toc-section-symbol") && role) {
      add(role, plain(node));
      return;
    }
    const ownRole = tree.attribute(node, "data-symbol-role");
    for (const child of tree.children(node))
      visit(child, ownRole === "primary" || ownRole === "secondary" ? ownRole : role);
  };
  visit(item);
  for (const { file } of tocSourceLocations(
    tree.attribute(item, "data-toc-files"),
    tree.attribute(item, "data-toc-locations"),
  ))
    add("file", file);
  return {
    title: [...values.title],
    file: [...values.file],
    primary: [...values.primary],
    secondary: [...values.secondary],
  };
}
