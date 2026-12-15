import remarkStructuredSections from "../../plugins/markdown/remark-structured-sections.mjs";
import remarkDocCleanup from "../../plugins/markdown/remark-doc-cleanup.mjs";
import remarkLocalImages from "../../plugins/markdown/remark-local-images.mjs";
import remarkDetails from "../../plugins/markdown/remark-details.mjs";
import remarkCustomBlocks from "../../plugins/markdown/remark-custom-blocks.mjs";
import remarkAlignComments from "../../plugins/markdown/remark-align-comments.mjs";
import remarkReviewDiff, { remarkReviewContext } from "../../plugins/markdown/remark-review-diff.mjs";
import { externalFencedMedia, rehypeExtensions, remarkExtensions } from "./reader-extension.mjs";
import rehypeReaderCode from "../../render/code/rehype-reader-code.mjs";
import rehypeSectionFolds from "../../plugins/markdown/rehype-section-folds.mjs";
import rehypeSemanticInlineCode from "../../plugins/markdown/rehype-semantic-inline-code.mjs";
import remarkCodeMetadata from "../authoring/comments/remark-code-metadata.mjs";

/**
 * Development and production builds use the same ordered Markdown
 * pipeline. Options stay at the boundary so individual plugins remain pure.
 */
export function readerRemarkPlugins({ images = {}, commentGate, domain = null, nativePlanning } = {}) {
  return [
    ...(commentGate ? [commentGate] : []),
    remarkReviewContext,
    remarkStructuredSections,
    ...remarkExtensions,
    remarkDetails,
    remarkDocCleanup,
    ...(nativePlanning ? [nativePlanning] : []),
    [remarkLocalImages, { externalFencedMedia, ...images }],
    remarkReviewDiff,
    ...(domain ? [[remarkCustomBlocks, domain]] : [remarkCustomBlocks]),
    remarkAlignComments,
    remarkCodeMetadata,
  ];
}

export function readerRehypePlugins(headingPlugin, codeOptions = {}) {
  const structure = [
    rehypeSemanticInlineCode,
    ...(headingPlugin ? [headingPlugin] : []),
    ...rehypeExtensions,
    rehypeSectionFolds,
  ];
  const code = [rehypeReaderCode, codeOptions];
  // Metadata and folding consume the unexpanded Markdown structure. Ordinary
  // fenced highlighting only replaces pre/code leaves, so defer expansion until
  // those passes have finished. Context-sensitive extensions retain their old
  // ordering; their transformers may intentionally observe the surrounding tree.
  return codeOptions.inline || codeOptions.transformers?.length || codeOptions.parseMetaString
    ? [code, ...structure]
    : [...structure, code];
}
