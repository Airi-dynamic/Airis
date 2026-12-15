/** The private native template remains complete. A supported public reader
 * starts from its authenticated logical root instead of carrying every
 * chapter, heading and placeholder in the HTML parser's initial tree. The
 * native search handoff already places its seed immediately after the accepted
 * outer article; use that same boundary as rich-heading compaction. */
export function placeLogicalReaderWindow(html) {
  const marker = /<script\b(?=[^>]*\bid="airi-logical-document")[^>]*>([^<]*)<\/script>/u.exec(html);
  if (!marker || JSON.parse(marker[1]).nativeWindow !== 1) return html;
  const opening = /<article\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/u.exec(html),
    seed = html.indexOf('<script id="airi-page-search"', opening?.index ?? 0),
    end = seed < 0 ? -1 : html.lastIndexOf("</article>", seed);
  if (!opening || end < opening.index + opening[0].length)
    throw Error("Logical reader lost its native article handoff");
  return (
    html.slice(0, opening.index) +
    opening[0].slice(0, -1) +
    " data-logical-window></article>" +
    html.slice(end + "</article>".length)
  );
}
