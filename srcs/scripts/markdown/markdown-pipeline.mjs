/** Astro/direct callers retain their explicit author gate. */
import { readerRemarkPlugins as corePlugins } from "./markdown-pipeline-core.mjs";
import remarkCodeCommentGate from "../authoring/comments/remark-code-comment-gate.mjs";
export { readerRehypePlugins } from "./markdown-pipeline-core.mjs";
export function readerRemarkPlugins({ enforceComments = false, ...options } = {}) {
  return corePlugins({ ...options, commentGate: enforceComments ? remarkCodeCommentGate : undefined });
}
