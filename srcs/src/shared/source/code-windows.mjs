/** Join adjacent display windows without retokenizing, dropping lines, or losing split-line styles. */
export function mergeCodeWindows(windows) {
  const palette = [],
    styleIds = new Map(),
    lines = [[]],
    lexical = [[]],
    links = [],
    docComments = [];
  let text = "",
    column = 0;
  for (let w = 0; w < windows.length; w++) {
    const window = windows[w];
    if (w && windows[w - 1].end !== window.start) throw Error("Non-contiguous code windows");
    if (!["airi-code/1", "airi-code/2", "airi-code/3"].includes(window.code?.abi))
      throw Error("Missing precomputed source tokens");
    const colors = window.code.palette.map((tuple) => {
      const key = JSON.stringify(tuple);
      if (!styleIds.has(key)) {
        styleIds.set(key, palette.length);
        palette.push(tuple);
      }
      return styleIds.get(key);
    });
    docComments.push(
      ...(window.code.docComments ?? []).map((row) => ({
        ...row,
        offset: row.offset + window.start - windows[0].start,
      })),
    );
    const skipLF = w > 0 && windows[w - 1].text.endsWith("\r") && window.text.startsWith("\n") ? 1 : 0,
      firstRow = lines.length - 1 - skipLF,
      firstColumn = column;
    for (const link of window.code.links ?? []) {
      const range = link.range;
      links.push({
        url: link.url,
        range: {
          ...range,
          startLineNumber: firstRow + range.startLineNumber,
          endLineNumber: firstRow + range.endLineNumber,
          startColumn: range.startColumn + (range.startLineNumber === 1 ? firstColumn : 0),
          endColumn: range.endColumn + (range.endLineNumber === 1 ? firstColumn : 0),
        },
      });
    }
    const parts = window.text.split(/\r\n|\r|\n/u);
    for (let row = skipLF; row < parts.length; row++) {
      if (row > skipLF) {
        lines.push([]);
        lexical.push([]);
        column = 0;
      }
      const runs = window.code.lines[row] ?? [];
      for (let i = 0; i < runs.length; i += 2) {
        const line = lines.at(-1),
          start = column + runs[i],
          color = colors[runs[i + 1]];
        if (!line.length || line.at(-1) !== color) line.push(start, color);
      }
      const roles = window.code.lexical?.[row] ?? [0, 0];
      for (let at = 0; at < roles.length; at += 2) {
        const line = lexical.at(-1);
        if (!line.length || line.at(-1) !== roles[at + 1]) line.push(column + roles[at], roles[at + 1]);
      }
      column += parts[row].length;
    }
    text += window.text;
  }
  return {
    text,
    start: windows[0].start,
    end: windows.at(-1).end,
    firstLine: windows[0].geometry
      ? windows[0].geometry.lineNumber -
        (windows[0].geometry.skipUnits && windows[0].text.startsWith("\n") ? 1 : 0)
      : windows[0].line,
    ...(windows[0].sourceGeometry ? { sourceGeometry: windows[0].sourceGeometry } : {}),
    code: {
      abi: windows.every((window) => window.code.abi === "airi-code/3")
        ? "airi-code/3"
        : windows.every((window) => window.code.abi !== "airi-code/1")
          ? "airi-code/2"
          : "airi-code/1",
      language: windows[0].code.language,
      palette,
      links,
      docComments,
      lines,
      ...(windows.every((window) => window.code.lexical) ? { lexical } : {}),
    },
  };
}

export function bytePosition(text, offset) {
  const bytes = new TextEncoder().encode(text);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > bytes.length ||
    (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80)
  )
    throw Error("Invalid UTF-8 source position");
  const parts = new TextDecoder().decode(bytes.subarray(0, offset)).split(/\r\n|\r|\n/);
  return { lineNumber: parts.length, column: parts.at(-1).length + 1 };
}

export function positionByte(text, position) {
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  // A zero-width split at EOF omits the final empty row; Monaco does not.
  if (/[\r\n]$/u.test(text)) lines.push("");
  if (
    !Number.isSafeInteger(position.lineNumber) ||
    !Number.isSafeInteger(position.column) ||
    position.lineNumber < 1 ||
    position.lineNumber > lines.length ||
    position.column < 1
  )
    throw Error("Position outside code window");
  // Monaco stores a leading BOM separately from the first line's visible
  // content. Frozen bytes retain it; query columns must skip exactly that BOM.
  const bom = position.lineNumber === 1 && text.startsWith("\ufeff") ? 1 : 0;
  const content = lines[position.lineNumber - 1].replace(/\r\n$|\r$|\n$/u, "").slice(bom);
  let column = position.column - 1;
  if (column > content.length) {
    if (position.clamp === "line") column = content.length;
    else throw Error("Position outside code window");
  }
  const prior = content.charCodeAt(column - 1),
    next = content.charCodeAt(column);
  if (prior >= 0xd800 && prior <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    if (position.affinity === "before") column--;
    else throw Error("Position splits a UTF-16 surrogate pair");
  }
  const prefix =
    lines.slice(0, position.lineNumber - 1).join("") + lines[position.lineNumber - 1].slice(0, bom + column);
  return new TextEncoder().encode(prefix).length;
}
