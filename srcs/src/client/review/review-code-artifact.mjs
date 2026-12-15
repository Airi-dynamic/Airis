import { mergeCodeWindows } from "../../shared/source/code-windows.mjs";

/** Discovery only reads row identity. Native source/tokens belong to activation,
 * not to passive review-window materialization. */
export function reviewCodeRowCount(host) {
  let count = 0;
  for (const node of host.children)
    if (node.matches(".rd-row")) {
      if (!node.querySelector("[data-code-artifact]")) return 0;
      count++;
    }
  return count;
}

export function reviewCodeArtifact(host) {
  const rows = [...host.children].filter((node) => node.matches(".rd-row"));
  if (!rows.length || !rows.every((row) => row.querySelector("[data-code-artifact]"))) return null;
  const sides = { before: [], after: [] },
    sourceLines = { before: [], after: [] },
    notes = { before: [], after: [] },
    changes = [];
  let run = null;
  for (const row of rows) {
    const begin = [sides.before.length + 1, sides.after.length + 1];
    for (const side of ["before", "after"]) {
      const cell = row.querySelector(`.rd-${side}[data-review-line]`);
      if (!cell) continue;
      sides[side].push({
        text: cell.querySelector(".rd-code-text").textContent,
        code: JSON.parse(cell.dataset.codeArtifact),
      });
      sourceLines[side].push(Number(cell.dataset.reviewLine));
      const note = [...cell.querySelectorAll(".rd-note")].map((node) => node.textContent).join("");
      if (note) notes[side].push({ line: sides[side].length, text: note });
    }
    if (row.dataset.diffKind !== "equal") {
      run ??= [begin[0], 0, begin[1], 0];
      run[1] = sides.before.length + 1;
      run[3] = sides.after.length + 1;
    } else if (run) {
      changes.push(run);
      run = null;
    }
  }
  if (run) changes.push(run);
  const output = { changes, rows: rows.length, sourceOnly: Boolean(host.closest("[data-source-only]")) };
  for (const side of ["before", "after"]) {
    if (!sides[side].length)
      sides[side].push({
        text: "",
        code: { abi: "airi-code/1", palette: [], lines: [[]], language: "text" },
      });
    let offset = 0;
    const windows = sides[side].map((item, index) => {
      const newline = index + 1 < sides[side].length;
      const text = item.text + (newline ? "\n" : "");
      const start = offset;
      offset += new TextEncoder().encode(text).length;
      return {
        text,
        start,
        end: offset,
        line: index + 1,
        code: { ...item.code, lines: newline ? [...item.code.lines, []] : item.code.lines },
      };
    });
    output[side] = { ...mergeCodeWindows(windows), sourceLines: sourceLines[side], notes: notes[side] };
  }
  return output;
}
