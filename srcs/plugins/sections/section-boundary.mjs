const sectionEnd = /^<!--[\t ]+end-section[\t ]+-->[\t ]*$/u;

export const isSectionEnd = (node) =>
  node.type === "sectionEnd" || (node.type === "html" && sectionEnd.test(node.value));
