/** Compatibility text projection for source manifests and maintenance tools.
 * The Context parser consumes these bindings structurally, before projecting
 * validated phases; this expanded text must never supply author diagnostics. */
export function applyContextSourceBinding(body, binding) {
  if (!binding) return body;
  let value = body.replaceAll("\r\n", "\n");
  const header = binding.header;
  let rangeHeader = null;
  if (header) {
    if (/^lines:/mu.test(value)) throw Error("conflicting inline lines beside source reference");
    const source = /^([ \t]*)source:[^\n]*$/mu.exec(value);
    if (!source) throw Error("missing Context source header");
    const indent = source[1];
    value = value.replace(
      source[0],
      `${indent}source: ${header.source}` +
        (header.rangeHeaderIndex === undefined ? `\n${indent}lines: ${header.lines}` : ""),
    );
    if (header.rangeHeaderIndex !== undefined) {
      rangeHeader = { index: header.rangeHeaderIndex, text: `${indent}lines: ${header.lines}` };
    }
  }
  const cards = new Map(binding.cards.map((card) => [card.id, card.targets]));
  value = value.replace(/^([ \t]*)@source:[ \t]*ref:([^\s]+)[ \t]*$/gmu, (_match, indent, id) => {
    const targets = cards.get(id);
    if (!targets) throw Error(`missing source reference: ${id}`);
    return targets
      .map(
        (target) =>
          `${indent}@source: ${target.source}:${target.lines}${target.note ? ` — ${target.note}` : ""}`,
      )
      .join("\n");
  });
  if (rangeHeader) {
    const rows = value.split("\n");
    if (rangeHeader.index > rows.length) throw Error("source header layout exceeds Context");
    rows.splice(rangeHeader.index, 0, rangeHeader.text);
    value = rows.join("\n");
  }
  return value;
}
