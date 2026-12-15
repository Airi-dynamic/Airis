import { renderDocHtml } from "../../src/render-doc";
import { documentPageContent } from "../document/page/document-page-input.mjs";
import { buildChapters, buildToc, requiredDocumentTitle } from "../../src/components/page-meta";
import type { RenderDocOptions } from "../../src/render-doc";
export { renderDocumentOutline, renderDocumentOutlineEntries } from "./render-outline";
export { renderPortal } from "../portal/portal-render";
export { semanticKernel } from "../kernel/index.ts";

type StructuredSection = Exclude<ReturnType<Parameters<typeof buildToc>[1]["get"]>, undefined>;

type DocumentInput = Pick<
  RenderDocOptions,
  "collection" | "sourceDigest" | "chapters" | "showRightPane" | "identity" | "navigation" | "minimap"
> & {
  id: string;
};
type DocumentAssets = Omit<
  RenderDocOptions,
  keyof DocumentInput | "title" | "toc" | "contentHtml" | "currentSlug"
>;

export { buildChapters, requiredDocumentTitle };
/** Native content already owns its article/search structure. This entry only
 * renders the common application shell; no Markdown document is fabricated. */
export function renderLogicalDocument(
  input: DocumentInput,
  content: { title: string; html: string; paletteHtml: string; code: boolean; diagram: boolean },
  assets: DocumentAssets,
  logicalOutline?: RenderDocOptions["logicalOutline"],
) {
  return renderDocHtml({
    ...assets,
    ...input,
    currentSlug: input.collection ? `${input.collection}/${input.id}` : input.id,
    title: content.title,
    toc: [],
    logicalOutline,
    contentHtml: content.html,
    nativeContent: content,
  });
}
export function renderDocument(
  input: DocumentInput,
  compiled: {
    html: string;
    headings: { depth: number; slug: string; text: string }[];
    metadata: { title: string | null; sections: [string, StructuredSection][] };
  },
  assets: DocumentAssets,
  logicalOutline?: RenderDocOptions["logicalOutline"],
) {
  const content = documentPageContent(compiled);
  return renderDocHtml({
    ...assets,
    ...input,
    currentSlug: input.collection ? `${input.collection}/${input.id}` : input.id,
    title:
      content.metadata.title ??
      (() => {
        throw new Error(`文档缺少 Section 标题: ${input.id}`);
      })(),
    toc: logicalOutline ? [] : buildToc(content.headings, new Map(content.metadata.sections)),
    logicalOutline,
    contentHtml: content.html,
  });
}

/** Shared-resource native pages already own the exact rich outline rows.
 * Their SSR shell does not reconstruct a second complete directory. */
export function renderNativeDocument(
  input: DocumentInput,
  compiled: Parameters<typeof renderDocument>[1],
  assets: DocumentAssets,
  logicalOutline: NonNullable<RenderDocOptions["logicalOutline"]>,
) {
  return renderDocument(input, compiled, assets, logicalOutline);
}
