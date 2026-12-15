/** Only lists lowered from Markdown receive this provenance. An explicit
 * ordinal keeps native counters stable when earlier items are not mounted;
 * the renderer, typography and marker remain the browser's original list. */
export function nativeMarkdownList(list, syntax) {
  list.properties = { ...list.properties, "data-native-structure": "list" };
  let ordinal = syntax.start ?? 1;
  for (const child of list.children) {
    if (child.tagName !== "li") continue;
    child.properties = {
      ...child.properties,
      "data-native-list-item": "",
      ...(syntax.ordered ? { value: ordinal++ } : {}),
    };
    // Markdown's task checkbox is immutable author state, disabled by the
    // GFM lowering. Keep it in its actual first formatting context; it must
    // not turn a task with thousands of paragraphs into one atomic item.
    if (child.properties.className?.includes("task-list-item")) {
      const first = child.children.find((node) => node.type === "element"),
        control = first?.tagName === "p" ? first.children.find((node) => node.type === "element") : first;
      if (
        control?.tagName === "input" &&
        control.properties.type === "checkbox" &&
        control.properties.disabled === true
      )
        control.properties["data-native-task"] = "";
    }
    const children = [];
    let inline = [];
    const flush = () => {
      if (!inline.length) return;
      if (inline.some((node) => node.type !== "text" || node.value.trim()))
        children.push({
          type: "element",
          tagName: "span",
          properties: { className: ["reader-list-line"], style: "display:block" },
          children: inline,
        });
      else children.push(...inline);
      inline = [];
    };
    for (const node of child.children) {
      if (
        node.type === "element" &&
        ["p", "ul", "ol", "blockquote", "pre", "table", "div", "hr"].includes(node.tagName)
      ) {
        flush();
        children.push(node);
      } else inline.push(node);
    }
    flush();
    child.children = children;
    // A truly empty native item still owns a line and a marker. Other items
    // expose their first descendant formatting context in the logical model,
    // including an item starting with a quote or another list.
    if (!children.some((node) => node.type !== "text" || node.value.trim()))
      child.properties["data-native-list-atomic"] = "";
  }
  return list;
}
