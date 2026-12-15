/** Physical top-level fences eligible for source rewriting. Nested container
 * fences remain untouched; rendered-fence-inventory owns semantic code nodes. */
export function scanEditableMarkdownFences(source) {
  const fences = [];
  const lines = String(source).split(/\r?\n/u);
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence.marker}{${fence.length},}[ \\t]*$`, "u");
      if (close.test(line)) {
        fence.record.end = index + 1;
        fence.record.closed = true;
        fence = null;
      }
      continue;
    }
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!match) continue;
    const markerRun = match[1];
    const info = match[2].trim();
    // CommonMark does not open a backtick fence whose info string contains a backtick.
    if (markerRun[0] === "`" && info.includes("`")) continue;
    const infoMatch = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(info);
    const record = {
      line: index + 1,
      end: null,
      closed: false,
      lang: infoMatch?.[1] ?? "",
      meta: infoMatch?.[2] ?? "",
      info,
      marker: markerRun[0],
      markerLength: markerRun.length,
    };
    fences.push(record);
    fence = { marker: markerRun[0], length: markerRun.length, record };
  }
  return fences;
}
