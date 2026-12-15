const hasClass = (node, name) => {
  const classes = node?.properties?.className ?? [];
  return (Array.isArray(classes) ? classes : String(classes).split(" ")).includes(name);
};
/** The head's second row: summary or Context introduction. */
function headBody(head) {
  let body = head.children[1];
  if (!body) {
    body = {
      type: "element",
      tagName: "div",
      properties: { className: ["section-head-body"] },
      children: [],
    };
    head.children.push(body);
  }
  return body;
}
const ownerOf = (node) =>
  node.properties?.dataSectionSummary ??
  node.properties?.["data-section-summary"] ??
  node.properties?.dataSectionContext ??
  node.properties?.["data-section-context"];

/** Group top-level section DSL headings before search offsets are generated. */
export default function rehypeSectionFolds() {
  return (tree, file, parent = null) => {
    const children = [],
      stack = [];
    let outline;
    const append = (node) => (stack.at(-1)?.body.children ?? children).push(node);
    for (const node of tree.children ?? []) {
      if (node.type === "element" && node.properties?.dataSectionEnd !== undefined) {
        const closed = stack.pop();
        if (closed) {
          closed.section.properties.dataSectionExplicitEnd = "";
          outline ??= new Map((file?.data?.astro?.headings ?? []).map((heading) => [heading.slug, heading]));
        }
        continue;
      }
      // Markdown collects footnotes for the whole document after all chapters.
      if (node.type === "element" && node.properties?.dataFootnotes === true) {
        children.push(node);
        continue;
      }
      const depth = node.type === "element" && /^h[1-6]$/.test(node.tagName) ? Number(node.tagName[1]) : 0;
      if (depth) while (stack.length && stack.at(-1).depth >= depth) stack.pop();
      const classes = node.properties?.className ?? [];
      const names = Array.isArray(classes) ? classes : classes.split(" ");
      const title =
        names.includes("document-title") ||
        (depth === 1 &&
          !node.properties?.dataOutlineNumber &&
          !names.includes("structured-section") &&
          !children.some((child) => child.tagName?.match(/^h[1-6]$/) || child.tagName === "section"));
      if (depth && node.properties?.id && !title) {
        const id = node.properties.id;
        if (!id) throw new Error("Section heading has no stable id");
        const row = outline?.get(id);
        if (row) row.parent = stack.at(-1)?.id ?? parent;
        const bodyId = `${id}-body`;
        const numberAt = node.children.findIndex((child) =>
          child.properties?.className?.includes("section-number"),
        );
        const number = numberAt >= 0 ? node.children.splice(numberAt, 1)[0] : null;
        if (!names.includes("structured-section")) {
          node.properties.className = [...names, "section-heading-row"];
          node.children = [
            {
              type: "element",
              tagName: "span",
              properties: { className: ["section-heading-main"] },
              children: [
                {
                  type: "element",
                  tagName: "span",
                  properties: { className: ["section-title-line"] },
                  children: [
                    {
                      type: "element",
                      tagName: "span",
                      properties: { className: ["section-topic"] },
                      children: node.children,
                    },
                  ],
                },
              ],
            },
          ];
        }
        node.children.unshift({
          type: "element",
          tagName: "button",
          properties: {
            type: "button",
            className: ["section-fold-toggle"],
            dataSectionToggle: id,
            ariaExpanded: "true",
            ariaControls: bodyId,
            dataSearchIgnore: "",
            ariaLabel: `折叠章节 ${node.properties["data-section-number"] ?? id.replace("section-", "")}`,
          },
          children: [
            {
              type: "element",
              tagName: "i",
              properties: { ariaHidden: "true", dataSearchIgnore: "" },
              children: [],
            },
            ...(number ? [number] : []),
          ],
        });
        const body = {
          type: "element",
          tagName: "div",
          properties: { id: bodyId, className: ["section-body"], dataSectionBody: id, dataSearchFolded: "" },
          children: [],
        };
        // The section head owns the whole heading control: band, fold toggle,
        // short title and the chapter's summary or introduction. The <hN>
        // keeps only the title so outlines, anchors and labels stay short.
        const head = {
          type: "element",
          tagName: "header",
          properties: { className: ["section-head"], dataSectionHead: id, dataSectionDepth: String(depth) },
          children: [node],
        };
        const section = {
          type: "element",
          tagName: "section",
          properties: { className: ["reader-section"], dataReaderSection: id },
          children: [head, body],
        };
        if (stack.length) stack.at(-1).head.properties["data-section-branch"] = "";
        append(section);
        stack.push({ depth, body, heading: node, head, section, id });
      } else if (stack.length && node.type === "element" && ownerOf(node) === stack.at(-1).id) {
        // Keep this chapter's summary or introduction inside its head, visible
        // when its own body folds; the chapter still belongs to its ancestor's body.
        const head = stack.at(-1).head;
        if (hasClass(node, "section-context")) {
          // The overview follows the title's text column. The shared Context
          // disclosure occupies the full head width as its final, joined row.
          const overview = node.children.find((child) => hasClass(child, "section-context-overview"));
          if (overview) headBody(head).children.push(overview);
          node.children = node.children.filter((child) => child !== overview);
          // The lower-left control is independent of the introduction. A
          // zero-width slot preserves the heading's original number column.
          const context = node.children.find((child) => hasClass(child, "ctx-context"));
          const slot = context?.children.find((child) => hasClass(child, "ctx-entry-slot"));
          if (slot && overview) {
            head.children.push({
              type: "element",
              tagName: "div",
              properties: { className: ["section-context-entry"] },
              children: slot.children,
            });
            context.children = context.children.filter((child) => child !== slot);
          }
          head.properties["data-section-context-head"] = "";
          head.children.push(node);
        } else headBody(head).children.push(node);
      } else append(node);
    }
    tree.children = children;
  };
}
