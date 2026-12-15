import { renderToString } from "react-dom/server";
import { buildToc, buildTocEntries, computeTocRange } from "../../src/components/page-meta";
import TocNav, { TocRow } from "../../src/components/TocNav";
import { readerTocItems } from "../../src/components/page-navigation";
import { readerNavigationRows } from "../../src/shared/navigation/reader-navigation.mjs";
import { documentPageContent } from "../document/page/document-page-input.mjs";

type StructuredSection = Exclude<ReturnType<Parameters<typeof buildToc>[1]["get"]>, undefined>;

export function renderDocumentOutline(
  document: Parameters<typeof documentPageContent>[0],
  navigation?: object,
) {
  const toc = buildToc(document.headings, new Map(document.metadata.sections));
  return renderToString(<TocNav tocItems={computeTocRange(toc).tocItems} sources={navigation} />);
}

/** Both source placements consume these exact rich rows. Page chrome and
 * browser resources are produced by the enclosing renderer independently. */
export function* renderDocumentOutlineEntries(
  document: Parameters<typeof documentPageContent>[0],
  state: {
    sections?: Parameters<typeof buildTocEntries>[1];
    numbering?: Parameters<typeof readerNavigationRows>[1];
  } = {},
) {
  const sections = state.sections ?? new Map<string, StructuredSection>(document.metadata.sections),
    items = readerTocItems(buildTocEntries(document.headings, sections));
  for (const { item, section } of readerNavigationRows(items, state.numbering))
    yield {
      section,
      html: renderToString(<TocRow entry={item} section={section} />),
    };
}
