/* global __AIRI_CPP_COMMENT_FORMATS__ */
import { diffChars } from "diff";
import { displayWidth } from "../../src/shared/text-width.mjs";
import { codeArtifactFromHast } from "../authoring/comments/code-artifact.mjs";

const COMMENT_FORMATS =
  typeof __AIRI_CPP_COMMENT_FORMATS__ === "undefined"
    ? { gap: 4, maxColumn: 100 }
    : __AIRI_CPP_COMMENT_FORMATS__;

export const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
export const jsonScript = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
function segments(text, offset, changed) {
  let html = "",
    start = 0,
    last = changed.has(offset);
  for (let i = 1; i <= text.length; i++) {
    const next = changed.has(offset + i);
    if (i === text.length || next !== last) {
      const piece = esc(text.slice(start, i));
      html += last ? `<mark>${piece}</mark>` : piece;
      start = i;
      last = next;
    }
  }
  return html;
}
function colored(tokens, text, changed) {
  if (!tokens) return segments(text, 0, changed);
  let offset = 0;
  return tokens
    .map((t) => {
      const value = segments(t.content, offset, changed);
      offset += t.content.length;
      return `<span style="${esc(
        Object.entries(t.htmlStyle ?? {})
          .map(([k, v]) => `${k}:${v}`)
          .join(";"),
      )}">${value}</span>`;
    })
    .join("");
}
function inlineDiff(left, right, kind) {
  const before = new Set(),
    after = new Set();
  if (kind === "modified" && left.length + right.length < 16000) {
    // The existing input-size guard bounds this exact diff. A wall-clock
    // timeout used to silently omit marks under load, changing output bytes
    // with worker scheduling and poisoning otherwise valid cache entries.
    const pieces = diffChars(left, right);
    let a = 0,
      b = 0;
    for (const p of pieces ?? []) {
      if (p.removed) for (let i = 0; i < p.value.length; i++) before.add(a++);
      else if (p.added) for (let i = 0; i < p.value.length; i++) after.add(b++);
      else {
        a += p.value.length;
        b += p.value.length;
      }
    }
  }
  return { before, after };
}
const displayKind = (row) => {
  const before = row.old !== null && row.beforeRole === "change";
  const after = row.new !== null && row.afterRole === "change";
  return before && after ? "modified" : before ? "deleted" : after ? "added" : "equal";
};
function indexNotes(notes) {
  const index = Object.assign(Object.create(null), { before: new Map(), after: new Map() });
  for (const note of notes) {
    const files = index[note.side];
    if (!files) continue;
    if (!files.has(note.file)) files.set(note.file, new Map());
    const lines = files.get(note.file);
    if (!lines.has(note.line)) lines.set(note.line, []);
    lines.get(note.line).push(note);
  }
  return index;
}
function noteColumns(block, notes) {
  const result = { before: 0, after: 0 };
  for (const side of ["before", "after"]) {
    const ref = block[side],
      lines = notes[side].get(ref.path);
    if (!lines) continue;
    for (let i = 0; i < ref.lines.length; i++) {
      if (!lines.has(ref.start + i)) continue;
      const width = displayWidth(ref.lines[i], 4);
      if (width + COMMENT_FORMATS.gap <= COMMENT_FORMATS.maxColumn)
        result[side] = Math.max(result[side], width + COMMENT_FORMATS.gap);
    }
  }
  return result;
}
function noteSuffixes(text, column, notes) {
  if (!notes.length) return [];
  const width = displayWidth(text, 4),
    gap = " ".repeat(
      Math.max(
        COMMENT_FORMATS.gap,
        width + COMMENT_FORMATS.gap <= COMMENT_FORMATS.maxColumn ? column - width : COMMENT_FORMATS.gap,
      ),
    );
  return notes.map((note, index) => `${index ? "  " : gap}// ${note.text}`);
}
function rowHtml(model, block, row, part, index, columns, noteIndex) {
  const text = (side) =>
    row[side === "before" ? "old" : "new"] === null
      ? ""
      : block[side].lines[row[side === "before" ? "old" : "new"]];
  const kind = displayKind(row),
    changed = inlineDiff(text("before"), text("after"), kind);
  const cell = (side) => {
    const n = row[side === "before" ? "old" : "new"],
      ref = block[side],
      line = n === null ? null : ref.start + n;
    const notes = noteSuffixes(text(side), columns[side], noteIndex[side].get(ref.path)?.get(line) ?? []);
    const role = row[`${side}Role`] ?? "core",
      hint = role === "change" ? "变更行" : role === "core" ? "核心上下文" : "保留的周边上下文";
    const artifact = codeArtifactFromHast({
      tagName: "pre",
      properties: { dataLanguage: ref.path?.split(".").at(-1) ?? "text" },
      children: [
        {
          tagName: "code",
          children: (ref.tokens?.[n] ?? [{ content: text(side) }]).map((token) => ({
            tagName: "span",
            properties: {
              style: Object.entries(token.htmlStyle ?? {})
                .map(([key, value]) => `${key}:${value}`)
                .join(";"),
            },
            children: [{ type: "text", value: token.content }],
          })),
        },
      ],
    });
    return `<div class="rd-cell rd-${side}${line === null ? " rd-empty" : ""}" data-code-artifact="${esc(JSON.stringify(artifact))}"${line === null ? ' aria-hidden="true"' : ` data-review-side="${side}" data-review-path="${esc(ref.path)}" data-review-line="${line}" data-review-role="${role}"`}><span class="rd-line" data-search-ignore title="${hint}">${line ?? ""}</span><code><span class="rd-code-line"><span class="rd-code-text">${colored(ref.tokens?.[n], text(side), changed[side])}</span>${notes.map((note) => `<span class="rd-note" data-search-boundary title="作者注释，不属于原始源码">${esc(note)}</span>`).join("")}</span></code></div>`;
  };
  return `<div class="rd-row rd-${kind}" id="${model.id}-${part}-${index}" data-diff-kind="${kind}">${cell("before")}${cell("after")}</div>`;
}
function foldHtml(model, block, rows, part, start, columns, noteIndex) {
  const id = `${model.id}-fold-${part}-${start}`;
  const buttons = [
    ["top+", "从上展开 20 行", "⌄"],
    ["bottom+", "从下展开 20 行", "⌃"],
    ["top-", "收回上端 20 行", "−⌄"],
    ["bottom-", "收回下端 20 行", "−⌃"],
    ["all", "全部展开", "↕"],
    ["none", "全部收回", "↥"],
  ]
    .map(
      ([action, label, icon]) =>
        `<button type="button" data-diff-fold="${action}" aria-label="${label}" title="${label}" aria-controls="${id}-body">${icon}</button>`,
    )
    .join("");
  // Boundaries measured from BOTH ends let either control disclose exactly 20
  // rows, including when the retained interval is not a multiple of 20.
  let chunks = "";
  const boundaries = new Set([0, rows.length]);
  for (let n = 20; n < rows.length; n += 20) {
    boundaries.add(n);
    boundaries.add(rows.length - n);
  }
  const edges = [...boundaries].sort((a, b) => a - b);
  for (let n = 0; n < edges.length - 1; n++) {
    const i = edges[n],
      end = edges[n + 1];
    chunks += `<div class="rd-fold-chunk" data-search-folded data-rows="${end - i}" hidden>${rows
      .slice(i, end)
      .map((r, k) => rowHtml(model, block, r, part, start + i + k, columns, noteIndex))
      .join("")}</div>`;
  }
  return `<div class="rd-fold" id="${id}" data-diff-fold-group><div class="rd-fold-bar" data-search-ignore><span><span data-fold-count>${rows.length}</span> 行未展开</span><span>${buttons}</span></div><div id="${id}-body">${chunks}</div></div>`;
}
// The left gutter already carries absolute source line numbers, so a block only
// needs to say which file it came from — and only when that answer changed. One
// path shared by both sides is one fact, so it prints once and without a side
// marker; two paths mean a rename, and then each needs saying whose it is.
function pairHtml(block) {
  const [before, after] = ["before", "after"].map((side) => block[side].path);
  const renamed = before && after && before !== after;
  const spans = renamed
    ? [
        ["旧", before],
        ["新", after],
      ].map(([side, path]) => `<span><span class="rd-pair-side">${side}</span>${esc(path)}</span>`)
    : [`<span>${esc(before ?? after ?? "—")}</span>`];
  return `<div class="rd-pair" data-search-ignore${renamed ? "" : ' data-rd-span="both"'}>${spans.join("")}</div>`;
}
// Between two align pairs of the same file the gutter jumps, but it cannot say
// how far. These lines were never excerpted, so unlike a fold there is nothing
// to disclose: the marker states the distance and carries no control.
function gapHtml(previous, block) {
  const skipped = ["before", "after"].map((side) => {
    const from = previous[side],
      to = block[side];
    if (!from.path || from.path !== to.path) return null;
    const lines = to.start - (from.start + from.lines.length);
    return lines > 0 ? lines : null;
  });
  if (skipped.every((lines) => lines === null)) return "";
  const [before, after] = skipped;
  const text =
    before === after
      ? `跳过 ${before} 行`
      : [
          ["旧", before],
          ["新", after],
        ]
          .filter(([, lines]) => lines !== null)
          .map(([side, lines]) => `${side} 跳过 ${lines} 行`)
          .join(" · ");
  return `<div class="rd-gap" data-search-ignore data-diff-gap><span>⋯ ${text} ⋯</span></div>`;
}
export function renderDiff(model) {
  const body = [],
    sides = {
      before: { present: false, width: 0 },
      after: { present: false, width: 0 },
    };
  // One index per semantic model, not one full notes scan per rendered cell.
  // Preserve note order within a source line, including duplicate annotations.
  const noteIndex = indexNotes(model.notes);
  for (const [part, block] of model.blocks.entries()) {
    const columns = noteColumns(block, noteIndex);
    for (const side of ["before", "after"]) {
      const source = block[side],
        summary = sides[side];
      summary.present ||= Boolean(source?.path);
      // Emit only the horizontal extent needed at runtime. Do not duplicate
      // every source file in an inline JSON model or split it into a line array.
      for (const [index, text] of (source?.lines ?? []).entries()) {
        const notes = noteSuffixes(
          text,
          columns[side],
          noteIndex[side].get(source.path)?.get(source.start + index) ?? [],
        );
        summary.width = Math.max(summary.width, displayWidth(text + notes.join(""), 4));
      }
    }
    const previous = part > 0 ? model.blocks[part - 1] : null;
    if (model.blocks.length > 1) {
      if (!previous || ["before", "after"].some((side) => previous[side].path !== block[side].path))
        body.push(pairHtml(block));
      else body.push(gapHtml(previous, block));
    }
    for (let i = 0; i < block.rows.length;) {
      const row = block.rows[i];
      if (row.display === "omit") {
        i++;
        continue;
      }
      if (row.display === "collapsed") {
        let end = i + 1;
        while (end < block.rows.length && block.rows[end].display === "collapsed") end++;
        body.push(foldHtml(model, block, block.rows.slice(i, end), part, i, columns, noteIndex));
        i = end;
        continue;
      }
      body.push(rowHtml(model, block, row, part, i++, columns, noteIndex));
    }
  }
  const paths = model.blocks[0];
  const pathLabels =
    model.mode === "source" ? ["before", "after"].filter((side) => paths[side].path) : ["before", "after"];
  const payload = {
    version: 3,
    sides,
  };
  const events = model.events
    .map(
      (e) => `<p class="rd-event">${esc(e.kind)} · ${esc(e.oldPath ?? "—")} → ${esc(e.newPath ?? "—")}</p>`,
    )
    .join("");
  const headingPaths =
    model.blocks.length > 1 || paths?.before?.path === paths?.after?.path
      ? ""
      : `<div class="rd-paths" data-search-ignore>${pathLabels.map((side) => `<span>${esc(paths?.[side]?.path ?? "—")}</span>`).join("")}</div>`;
  return `<section class="review-diff${model.mode === "source" ? " rd-source-view" : ""}" id="${model.id}" data-review-diff data-code-surface="editor"${model.mode === "source" ? " data-source-only" : ""}><header class="rd-head"><strong>${esc(model.title)}</strong>${model.mode === "source" ? "" : `<button type="button" data-diff-mode aria-label="切换双栏或统一视图">统一视图</button>`}</header>${events}${headingPaths}<div class="rd-body">${body.join("")}</div><script type="application/json" data-diff-model data-search-ignore>${jsonScript(payload)}</script></section>`;
}
