/** Recover only adjacent, verbatim native headers omitted by code-only ranges.
 * Never changes authored text or approves its explanation. */
import {
  annotationSourceIdentity,
  sourceCommentIntegrity,
} from "../../../scripts/authoring/comments/code-annotation-model.mjs";

export function retainedNativePrefixBounds({ source, text, language, meta = "", first, last }) {
  const rows = source.replaceAll("\r\n", "\n").split("\n");
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first < 2 ||
    last < first ||
    last > rows.length
  )
    return null;
  const check = (at) =>
    sourceCommentIntegrity({
      original: rows.slice(at - 1, last).join("\n"),
      text,
      language,
      meta,
    });
  const original = check(first);
  if (
    !original.comparable ||
    original.preserved ||
    !original.missing.length ||
    original.missing.some(
      (item) => !item.introduced || !item.requiresExact || item.anchor !== 0 || item.placement !== "leading",
    )
  )
    return null;
  let matched = null;
  // This is an adjacent comment-boundary search, not fuzzy source relocation.
  // Stop at executable/literal bytes and never search an entire project.
  for (let at = first - 1; at >= Math.max(1, first - 128); at--) {
    const prefix = rows.slice(at - 1, first - 1).join("\n");
    if (annotationSourceIdentity({ text: prefix, language, meta }).length) break;
    const result = check(at);
    if (result.comparable && result.preserved) matched = { first: at, last };
  }
  return matched;
}
