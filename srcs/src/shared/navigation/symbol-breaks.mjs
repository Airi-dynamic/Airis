/** Optional line opportunities preserve the exact symbol when selected/copied.
 * Qualifiers, snake case and camel/acronym boundaries are preferable to a
 * browser splitting the last letter of a long identifier. */
export function symbolBreakParts(value) {
  return String(value).split(/(?<=::)|(?<=_)|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/u);
}
export function symbolBreakGroups(value) {
  return String(value).split(/(?<=::)|(?<=->)|(?<=\.)/u);
}
export function setSymbolText(element, value) {
  element.replaceChildren(
    ...symbolBreakGroups(value).flatMap((group, index) => {
      const segment = document.createElement("span");
      segment.className = "symbol-group";
      segment.replaceChildren(
        ...symbolBreakParts(group).flatMap((part, at) => {
          const unit = document.createElement("span");
          unit.className = "symbol-part";
          unit.textContent = part;
          return at ? [document.createElement("wbr"), unit] : [unit];
        }),
      );
      return index ? [document.createElement("wbr"), segment] : [segment];
    }),
  );
}
