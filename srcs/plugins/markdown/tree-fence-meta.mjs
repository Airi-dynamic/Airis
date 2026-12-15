import { protectDslInlineCode } from "../dsl/syntax/dsl-code-spans.mjs";

// This compiler-only exemption belongs to fence metadata, not reader prose.
// Do not strip arbitrary key=value text or anything in an explicit code span.
export function treeFenceTitle(meta) {
  const protectedCode = protectDslInlineCode(String(meta ?? ""));
  return protectedCode
    .restore(protectedCode.text.replace(/(?:^|\s)skip-comment-check=[^\s]+(?=\s|$)/gu, " "))
    .trim();
}
