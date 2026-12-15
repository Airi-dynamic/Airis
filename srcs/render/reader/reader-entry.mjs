/** The classic reader entry follows all core data, before optional resources.
 * Keep relocation identical for the static compiler and standalone CLI. */
export function placeReaderEntry(html, source, before = "") {
  const entry = `<script>${source}</script>`;
  html = html.replace(entry, "");
  if (before) html = html.replace(before, "");
  const at = html.lastIndexOf("</body>");
  return at < 0 ? html : html.slice(0, at) + before + entry + html.slice(at);
}
