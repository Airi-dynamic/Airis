/** Linear build-only annotation. Never use :has() over thousands of source cards. */
export function prepareSourceRanges(html) {
  const parts = [],
    stack = [];
  let last = 0;
  const tokens =
    /<(?:script|style)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/(?:script|style)>|<\/?section\b(?:[^"'<>]|"[^"]*"|'[^']*')*>|<pre\b(?:[^"'<>]|"[^"]*"|'[^']*')*>|<code\b(?:[^"'<>]|"[^"]*"|'[^']*')*\bclass="[^"]*\bctx-range\b[^"]*"(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  for (const match of html.matchAll(tokens)) {
    parts.push(html.slice(last, match.index));
    let tag = match[0];
    if (/^<section\b/i.test(tag)) {
      const source = /\bclass="[^"]*\bsource-context\b/.test(tag);
      stack.push({ index: parts.length, source, editors: 0, covered: 0, blocks: 0, ranges: [] });
    } else if (/^<\/section/i.test(tag)) {
      const item = stack.pop();
      if (item?.source && item.blocks) {
        const covered = item.editors === 1 && item.covered === 1 && item.blocks === 1;
        parts[item.index] = parts[item.index]
          .replace(/\sdata-source-numbering="[^"]*"/, "")
          .replace(/>$/, covered ? ' data-source-numbering="covered">' : ' data-source-numbering="block">');
        // Legacy headers are hidden in favor of the gutter.
        for (const index of item.ranges)
          if (!/\sdata-search-copy(?:=|>)/u.test(parts[index]))
            parts[index] = parts[index].replace(/>$/, " data-search-copy>");
      }
    } else if (/^<pre\b/i.test(tag)) {
      const item = stack.findLast((s) => s.source);
      if (item) {
        item.blocks++;
        if (tag.includes('data-code-surface="editor"')) {
          item.editors++;
          if (tag.includes('data-code-numbering="source"')) item.covered++;
        }
      }
    } else if (/^<code\b/i.test(tag)) stack.findLast((s) => s.source)?.ranges.push(parts.length);
    parts.push(tag);
    last = match.index + tag.length;
  }
  parts.push(html.slice(last));
  return parts.join("");
}
