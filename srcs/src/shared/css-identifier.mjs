/** Read one CSS identifier, preserving its spelling and decoded DOM identity. */
export function readCssIdentifier(source) {
  const token = /^(?:\\[\da-fA-F]{1,6}\s?|\\.|[\w\u0080-\uffff-])+/u.exec(source)?.[0];
  if (!token) return null;
  return {
    source: token,
    value: token.replace(/\\([\da-fA-F]{1,6})\s?|\\(.)/gu, (_, hex, character) =>
      hex ? String.fromCodePoint(parseInt(hex, 16)) : character,
    ),
  };
}
