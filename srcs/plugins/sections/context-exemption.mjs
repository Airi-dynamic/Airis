/** An explicit author decision shared by Section fields and literal blocks. */
export const CONTEXT_EXEMPTION = "NO_NEED_TO_EXPLAIN";
export const isContextExemption = (line) => /^context:[ \t]*NO_NEED_TO_EXPLAIN[ \t]*$/u.test(line);
export const isCodeContextExemption = (node) =>
  node?.type === "html" && /^<!--\s*context:[ \t]*NO_NEED_TO_EXPLAIN\s*-->$/u.test(node.value.trim());
