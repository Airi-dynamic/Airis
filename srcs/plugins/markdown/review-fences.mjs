/** Lexical recognition is shared by compilation and source inventory. Missing
 * or invalid review metadata belongs to compilation diagnostics. */
export const isReviewFence = (node) =>
  node?.type === "code" && ["diff", "source"].includes(node.lang) && Boolean(node.meta);
