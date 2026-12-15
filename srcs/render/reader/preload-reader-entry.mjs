const readerPreload = /<link rel="preload" as="script" href="[^"]+" data-reader-entry-preload>/u;

export function stripReaderEntryPreload(html) {
  const match = readerPreload.exec(html);
  if (!match || match.index >= html.indexOf("</head>")) return html;
  return html.slice(0, match.index) + html.slice(match.index + match[0].length);
}

/** Discover the shared classic script in the head. Its body tag still runs
 * when the reader shell is present, before the optional tail finishes. */
export function preloadReaderEntry(html, href) {
  const end = html.indexOf("</head>");
  if (end < 0) return html;
  const head = html.slice(0, end);
  const tag = `<link rel="preload" as="script" href="${href}" data-reader-entry-preload>`;
  const updated = readerPreload.test(head)
    ? head.replace(readerPreload, tag)
    : head.replace(/<meta charset="[^"]+">/iu, (charset) => charset + tag);
  return head === updated ? html : updated + html.slice(end);
}
