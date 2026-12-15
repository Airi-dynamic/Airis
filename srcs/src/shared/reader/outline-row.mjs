/** One row frame for sections, Context entries and chapter links. Domain-specific
 * headings/evidence occupy the same link slot; the rail owns the fold glyph.
 * @param {string} id
 * @param {number} depth
 * @param {{parent?: string | null, part?: string, href?: string}} options
 */
export function outlineRowProps(id, depth, { parent = "", part, href = `#${id}` } = {}) {
  const level = Math.min(Math.max(depth, 1), 6);
  return {
    item: {
      className: `nav-item lvl-${level}`,
      "data-depth": level,
      "data-section-id": id,
      "data-section-parent": parent ?? "",
      "data-reading-part": part,
    },
    fold: /** @type {const} */ ({
      type: "button",
      className: "section-fold-toggle toc-section-toggle",
      "data-search-ignore": "",
      "aria-expanded": "true",
    }),
    link: { href, className: "toc-structured-section" },
  };
}
