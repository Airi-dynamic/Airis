/** Build-only disclosure. Keep original DSL roots and body nodes intact.
 * Retain only open ancestry, never a second tree of a large chapter's tokens. */
const BLOCK_FOLD_VERSION = "6";
const marker = `<!--airi-block-folds:${BLOCK_FOLD_VERSION}-->`;
export const isBlockHtmlPrepared = (html) => html.includes(marker);
const classAttribute = /\sclass="([^"]*)"/;
const codeLanguageAttribute = /\sdata-language="([^"]*)"/;
const has = (node, cls) => node.classNames?.includes(cls) ?? false;
const voids = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function scan(html, visit) {
  const stack = [];
  const tokens =
    /<!--[\s\S]*?-->|<(script|style)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1>|<\/?([a-z][\w:-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  for (const m of html.matchAll(tokens)) {
    const name = m[2]?.toLowerCase();
    if (!name || voids.has(name)) continue;
    if (m[0].startsWith("</")) {
      const at = stack.findLastIndex((n) => n.name === name);
      if (at < 0) continue;
      const node = stack[at];
      stack.length = at;
      node.close = m.index;
      node.end = m.index + m[0].length;
      visit(node, stack, false);
    } else {
      const classes = classAttribute.exec(m[0])?.[1] ?? "";
      const node = {
        name,
        start: m.index,
        open: m.index + m[0].length,
        tag: m[0],
        classes,
        classNames: classes ? classes.split(/\s+/) : null,
      };
      visit(node, stack, true);
      stack.push(node);
    }
  }
}
function edit(html, edits) {
  const parts = [];
  let cursor = 0;
  for (const e of edits.sort((a, b) => a.start - b.start)) {
    parts.push(html.slice(cursor, e.start), e.text);
    cursor = e.end;
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}
function removeLegacy(html) {
  if (!html.includes("data-block-fold open>")) return html;
  const edits = [];
  scan(html, (n, stack, opening) => {
    if (opening)
      n.legacy =
        has(n, "reader-block") &&
        /\sdata-block-fold(?:\s|>)/.test(n.tag) &&
        !/data-block-version=/.test(n.tag);
    else if (n.legacy) {
      edits.push({ start: n.start, end: n.open, text: "" }, { start: n.close, end: n.end, text: "" });
    } else if (n.name === "summary" && stack.at(-1)?.legacy)
      edits.push({ start: n.start, end: n.end, text: "" });
  });
  return edit(html, edits);
}

/** fragment means a rendered Markdown fragment; page only permits article.content. */
export function prepareBlockFolds(input, { scope = "fragment" } = {}) {
  let html = removeLegacy(input);
  html = html.replace(/<!--airi-block-folds:\d+-->/g, "");
  const prefix = scope === "fragment" ? marker : "";
  // Only these three roots can acquire a new disclosure.
  if (!html.includes("source-context") && !html.includes("custom-block") && !/<pre\b/i.test(html))
    return prefix + html;
  const blocks = [];
  scan(html, (n, stack, opening) => {
    if (opening) {
      const parent = stack.at(-1);
      n.excluded = !!parent?.excluded || has(n, "terminal-frame") || /\sdata-block-fold(?:\s|>)/.test(n.tag);
      n.reader = scope === "fragment" || !!parent?.reader || (n.name === "article" && has(n, "content"));
      n.owner = parent?.owner;
      if (
        !n.excluded &&
        n.reader &&
        !n.owner &&
        !has(n, "reader-block-shell") &&
        (has(n, "source-context") || has(n, "custom-block") || n.name === "pre")
      ) {
        n.owner = n;
        blocks.push(n);
      } else if (n.owner) {
        if (parent === n.owner && has(n, "cb-caption")) n.owner.caption = n;
        if (parent === n.owner && has(n, "xt-head")) n.owner.dslHead = n;
        if (
          (parent === n.owner || parent === n.owner.caption || parent === n.owner.dslHead) &&
          has(n, "cb-guide")
        )
          n.owner.guide = n;
        if (parent === n.owner && has(n, "inline-app-title")) n.owner.appTitle = n;
        if (parent === n.owner && has(n, "reader-media-title")) n.owner.mediaTitle = n;
        if (parent === n.owner && has(n, "reader-media-tools")) n.owner.mediaTools = n;
        if (parent === n.owner && has(n, "ctx-source")) n.owner.source = n;
        if (has(n, "ctx-entry") && !n.owner.contextEntry) n.owner.contextEntry = n;
        if (has(n, "ctx-entry-slot") && !n.owner.contextEntrySlot) n.owner.contextEntrySlot = n;
        if (parent === n.owner.guide && n.name === "summary") n.owner.heading = n;
        if (has(n, "xt-source-toggle")) n.owner.sourceToggle = n;
      }
    }
  });
  const edits = blocks
    .filter((n) => n.end)
    .map((n) => {
      const inner = (x) => html.slice(x.open, x.close);
      const original = html.slice(n.start, n.end);
      const untitledTable = has(n, "matrix") && !n.heading;
      let title,
        body = inner(n),
        tools = "",
        toolsClass = "",
        headingClass = "";
      if (n.guide?.end && n.heading?.end) {
        title = inner(n.heading).replace(/<span class="cb-head-action"[\s\S]*$/, "");
        headingClass = " " + n.heading.classes;
        // Tree DSLs used to remove only the guide <details>, leaving an empty
        // .xt-head plus its source button in the folded body.  The button then
        // lost the direct-child styling contract and rendered as the browser's
        // small grey square on a second row.  Treat the complete DSL head as
        // the source header and promote its controls into the shell toolbar.
        const header = n.caption ?? n.dslHead ?? n.guide;
        body = html.slice(n.open, header.start) + html.slice(header.end, n.close);
        const sourceTool = n.sourceToggle?.end ? html.slice(n.sourceToggle.start, n.sourceToggle.end) : "";
        const guideTool =
          '<details class="cb-guide reader-block-guide" data-search-ignore><summary class="cb-head-action" aria-label="符号说明"></summary>' +
          html.slice(n.heading.end, n.guide.close) +
          "</details>";
        tools = `<div class="reader-block-tools">${sourceTool}${guideTool}</div>`;
        toolsClass = " reader-block-with-guide";
      } else if (n.mediaTitle?.end && n.mediaTools?.end) {
        title = inner(n.mediaTitle);
        headingClass = " cb-head";
        tools = html
          .slice(n.mediaTools.start, n.mediaTools.end)
          .replace('class="reader-media-tools"', 'class="reader-block-tools reader-media-tools"');
        body = html.slice(n.mediaTools.end, n.close);
      } else if (n.appTitle?.end) {
        title = inner(n.appTitle);
        headingClass = " cb-head";
        body = html.slice(n.appTitle.end, n.close);
      } else if (n.source?.end) {
        title = inner(n.source);
        headingClass = " ctx-source";
        const removals = [{ start: n.source.start - n.open, end: n.source.end - n.open, text: "" }];
        if (n.contextEntry?.end) {
          tools = `<div class="reader-block-tools">${html.slice(n.contextEntry.start, n.contextEntry.end)}</div>`;
          toolsClass = " reader-block-with-context";
          const slot = n.contextEntrySlot ?? n.contextEntry;
          removals.push({ start: slot.start - n.open, end: slot.end - n.open, text: "" });
        }
        body = edit(inner(n), removals);
      } else {
        title =
          codeLanguageAttribute.exec(n.tag)?.[1] ||
          (has(n, "source-context")
            ? "源码"
            : untitledTable
              ? "表格"
              : has(n, "custom-block")
                ? "图表"
                : "代码");
        title = `<span class="reader-block-title">${title}</span>`;
      }
      const summary =
        '<summary class="reader-block-toggle' +
        headingClass +
        '"' +
        (n.name === "pre" || untitledTable ? " data-search-ignore" : "") +
        ">" +
        title +
        "</summary>";
      // Keep the disclosure's native slots stable while the reader mounts
      // and retires the scope map. WebKit can otherwise clamp the page scroll
      // to a layout in which the entire code body is temporarily absent.
      const overview =
        n.name === "pre" || has(n, "source-context")
          ? '<span class="reader-code-overview" data-search-ignore aria-hidden="true"></span>'
          : "";
      const disclosure =
        '<details class="reader-block" data-block-fold open data-block-version="' +
        BLOCK_FOLD_VERSION +
        '">' +
        summary +
        overview +
        (n.name === "pre" ? original : body) +
        "</details>";
      const shell =
        n.name === "pre"
          ? '<div class="reader-code reader-block-shell">' + disclosure + "</div>"
          : n.tag.replace(
              /class="([^"]*)"/,
              (_, c) => 'class="' + c + " reader-block-shell" + toolsClass + '"',
            ) +
            disclosure +
            tools +
            html.slice(n.close, n.end);
      return { start: n.start, end: n.end, text: shell };
    });
  return prefix + edit(html, edits);
}
