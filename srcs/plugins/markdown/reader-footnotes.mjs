export const readerFootnotes = {
  footnoteLabel: "脚注",
  footnoteLabelTagName: "p",
  footnoteLabelProperties: { className: ["reader-footnote-label"] },
  footnoteBackLabel: (note, reference) => `返回脚注 ${note + 1} 的第 ${reference} 处引用`,
};
