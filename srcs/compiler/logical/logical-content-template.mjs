import { logicalDocumentHtml } from "./logical-document-html.mjs";
import { readStoredLogicalRange } from "./storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../src/shared/logical/logical-range.mjs";
import { attachReadingMap, projectNativeReadingMap } from "../../render/minimap/reading-map.mjs";
import { placeReaderEntry } from "../../render/reader/reader-entry.mjs";
import { SEARCH_PROJECTION_VERSION } from "../../src/shared/search/search-projection.mjs";

const marker = (id, value) =>
  `<script id="${id}" type="application/json" data-search-ignore>${JSON.stringify(value).replaceAll("<", "\\u003c")}</script>`;

/** Ordinary source reuse and the DSL composition render the same completed
 * logical product through the current SSR shell. No persisted directory is
 * promoted to a live article plan to enter this delivery boundary. */
export async function renderLogicalContentTemplate({
  store,
  content,
  manifest,
  renderer,
  input,
  title,
  assets,
  minimapDelivery,
  pageData = {},
  signal,
}) {
  let paletteHtml = "",
    html = "";
  for await (const { value } of logicalRangeRows(
    content.palette,
    (ref) => readStoredLogicalRange(store, ref, signal),
    { signal },
  ))
    paletteHtml += value;
  const full = manifest.nativeWindow !== 1;
  if (full)
    for await (const chunk of logicalDocumentHtml(store, manifest, { signal, inner: true })) html += chunk;
  const bodyHtml = html,
    depths = content.outline.depths.all,
    clamp = (value) => Math.min(6, Math.max(1, value ?? 1));
  html = renderer.renderLogicalDocument(
    input,
    {
      title,
      html,
      paletteHtml,
      code: content.contentEvidence.code,
      diagram: content.contentEvidence.diagram,
    },
    { ...assets, deferPageVersion: true },
    {
      manifest: content.outline,
      minDepth: clamp(depths.min),
      maxDepth: clamp(depths.max),
    },
  );
  const seed = content.seed.inline
    ? marker("airi-page-search", content.seed.inline)
    : `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${SEARCH_PROJECTION_VERSION}" data-bytes="${content.seed.bytes}" data-seed-file="${content.seed.file}" data-seed-digest="${content.seed.body}" data-seed-encoding="${content.seed.encoding}"></script>`;
  const article = '<article class="content">',
    end = html.indexOf(article) + article.length + bodyHtml.length;
  if (html.slice(end, end + 10) !== "</article>") throw Error("Native page lost its article boundary");
  html = html.slice(0, end + 10) + marker("airi-logical-document", manifest) + seed + html.slice(end + 10);
  const nav = /<nav\b[^>]*data-reader-outline[^>]*>[\s\S]*?<\/nav>/u.exec(html);
  if (!nav) throw Error("Native page shell lost its outline surface");
  if (content.outline.root.count)
    html = html.replace(nav[0], () => nav[0] + marker("airi-logical-outline", content.outline));
  if (minimapDelivery) html = attachReadingMap(html, projectNativeReadingMap().manifest);
  html = placeReaderEntry(
    html,
    assets.clientJS,
    Object.entries(pageData)
      .map(([id, value]) => marker(id, value))
      .join(""),
  );
  return { html, full };
}
