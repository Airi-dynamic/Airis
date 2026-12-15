import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { parseInline, parseIndentTree, mapTree, extractMarkedType } from "../../dsl/syntax/dsl-syntax.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";

export const OWN_KINDS = {
  note: ["", "标出调用阶段、作用域或补充说明。"],
  object: ["object", "从这个根对象向下读持有和借用关系。"],
  owned: ["owned", "宿主负责对象从创建到释放的生命周期。"],
  manual: ["manual", "宿主必须显式释放对象。"],
  borrow: ["borrow", "临时借用对象，目标的生命周期由持有者决定。"],
  unique: ["unique", "宿主持有独占资源，宿主销毁时资源随之释放。"],
  shared: ["shared", "最后一个持有者放弃持有后，资源释放。"],
  raw: ["raw*", "通过裸指针观察对象，释放仍由持有者负责。"],
  weak: ["weak", "使用前先确认目标仍有效，持有者决定目标何时释放。"],
  ref: ["ref&", "引用绑定期间，目标必须持续有效。"],
  value: ["value", "值成员随宿主构造和销毁。"],
};

const OWN_LINK_RE = /^link\s+(\S+)\s*(<->|-->|=>|->)\s*(\S+?)\s*:\s*(.*)$/;

// Anchors are structural only in the primary label, never in // explanations.
function anchorMatchesInLabel(line, referenced = new Set()) {
  const text = protectDslInlineCode(line).text;
  const comment = /(?:^|\s)\/\//u.exec(text);
  const primary = [
    ...text.slice(0, comment?.index ?? text.length).matchAll(/\s&([A-Za-z_][\w-]*)(?=\s|$)/gu),
  ];
  if (primary.length || !comment) return primary;
  // Compatibility for older diagrams placing a structural endpoint last in
  // the comment. Only an actual link proves it is a control marker; ordinary
  // address expressions remain visible explanation text.
  const trailing = /\s&([A-Za-z_][\w-]*)$/u.exec(text);
  return trailing && referenced.has(trailing[1]) ? [trailing] : [];
}

const OWN_EDGE_KIND = { "->": "s", "=>": "r", "-->": "d", "<->": "b" };

function ownershipEdge(kind, from, to, item) {
  return {
    f: from,
    t: to,
    k: kind,
    lab: item.text ?? "",
    ret: item.ret ?? "",
    tip: item.note ?? "",
    hot: Boolean(item.hot),
    sources: (item.tags ?? [])
      .map((tag) => [tag.file, tag.loc].filter(Boolean).join(tag.file && tag.loc ? ":" : ""))
      .filter(Boolean),
    files: (item.tags ?? []).map((tag) => tag.file).filter(Boolean),
    locs: (item.tags ?? []).map((tag) => tag.loc).filter(Boolean),
  };
}

export function parseOwnership(body, meta) {
  if (!meta?.trim()) throw new Error("ownership 标题必须写在 fence 的 info string 中");
  if (body.includes("\t")) throw new Error("ownership 不允许 Tab；层级必须使用每级两个空格");
  const source = createDslSourceMap(body);
  const proseSpans = [];
  // 第一遍:按顶层指令切分 —— tree 段 / link 边 / 顶层 > 说明 / 普通树行
  const sections = []; // { title, lines: [] }
  const links = [];
  const proses = [];
  let cur = null;
  const sourceLines = body.split("\n");
  // Store indices, not suffix copies: repeated top-level prose stays linear.
  const nextNonEmpty = new Int32Array(sourceLines.length);
  let nextIndex = -1;
  for (let i = sourceLines.length - 1; i >= 0; i--) {
    nextNonEmpty[i] = nextIndex;
    if (sourceLines[i].trim()) nextIndex = i;
  }
  for (let index = 0; index < sourceLines.length; index++) {
    const raw = sourceLines[index];
    const lineNo = index + 1;
    const line = raw.trim();
    if (!line) continue;
    const indented = /^[\t ]/.test(raw);
    const leading = /^ */.exec(raw)?.[0].length ?? 0;
    if (leading % 2) throw new Error(`ownership 第 ${lineNo} 行必须使用每级两个空格缩进`);
    let m;
    if (!indented && (m = /^tree\s+(.+)$/.exec(line))) {
      cur = { title: parseInline(m[1].trim()), lines: [], lineNo, span: source.lineSpan(index) };
      sections.push(cur);
      continue;
    }
    if (!indented && (m = OWN_LINK_RE.exec(line))) {
      if (!sections.length) throw new Error(`ownership 第 ${lineNo} 行的 link 必须位于 tree 之后`);
      if (!m[4].trim()) throw new Error(`ownership 第 ${lineNo} 行的 link 说明不能为空`);
      links.push({
        ...ownershipEdge(OWN_EDGE_KIND[m[2]], m[1], m[3], parseInline(m[4] ?? "")),
        line: lineNo,
        span: source.lineSpan(index),
      });
      cur = null;
      continue;
    }
    // A top-level prose line followed by an indented node belongs to the tree
    // root; otherwise it is a full-width note.
    if (!indented && sections.length && line.startsWith("> ")) {
      const next = sourceLines[nextNonEmpty[index]];
      if (cur && next && /^ {2}/u.test(next)) {
        cur.lines.push({ raw, lineNo });
      } else {
        proses.push(line.slice(2));
        proseSpans.push(source.lineSpan(index));
        cur = null;
      }
      continue;
    }
    if (!cur) throw new Error(`ownership 第 ${lineNo} 行是游离内容；节点必须位于具名 tree 内`);
    cur.lines.push({ raw, lineNo });
  }
  if (!sections.length) throw new Error("ownership 至少需要一条具名 tree 声明");

  const anchors = new Set();
  const referenced = new Set(links.flatMap((edge) => [edge.f, edge.t]));
  const buildEntries = (lines) => {
    if (!lines.length) throw new Error("ownership tree 不能为空");
    let previousLevel = -1;
    for (const { raw, lineNo } of lines) {
      const level = (/^ */.exec(raw)?.[0].length ?? 0) / 2;
      if (level > previousLevel + 1) throw new Error(`ownership 第 ${lineNo} 行发生层级跳跃`);
      previousLevel = level;
      let text = raw.trim();
      const hot = text.startsWith("! ");
      if (hot) text = text.slice(2).trim();
      if (hot && text.startsWith("> ")) {
        throw new Error(`ownership 第 ${lineNo} 行的 ! 只能标记关系节点，不能标记说明分组`);
      }
      const prose = text.startsWith("> ");
      const declaration = /^(\w+)\s*:\s*(.*)$/u.exec(text);
      const kind = declaration?.[1]?.toLowerCase();
      if (!prose && (!kind || !OWN_KINDS[kind])) {
        throw new Error(
          `ownership 第 ${lineNo} 行必须以明确的关系种类开头: ${Object.keys(OWN_KINDS).join("/")}`,
        );
      }
      if (!prose && !declaration[2].trim())
        throw new Error(`ownership 第 ${lineNo} 行的关系节点内容不能为空`);
      const anchorMatches = anchorMatchesInLabel(text, referenced);
      if (anchorMatches.length > 1) throw new Error(`ownership 第 ${lineNo} 行最多只能声明一个锚点`);
      if (anchorMatches.length && anchors.has(anchorMatches[0][1])) {
        throw new Error(`ownership 第 ${lineNo} 行重复声明了锚点 "&${anchorMatches[0][1]}"`);
      }
      if (anchorMatches.length) anchors.add(anchorMatches[0][1]);
    }
    let entryIndex = 0;
    return mapTree(parseIndentTree(lines.map(({ raw }) => raw).join("\n")), (n) => {
      let line = n.line;
      let kind = "note";
      const originalLine = lines[entryIndex++];
      let hot = false;
      if (line.startsWith("! ")) {
        hot = true;
        line = line.slice(2).trim();
      }
      const pm = /^(\w+)\s*:\s*(.*)$/u.exec(line);
      if (pm && OWN_KINDS[pm[1].toLowerCase()]) {
        kind = pm[1].toLowerCase();
        line = pm[2];
      }
      // ` &锚点`:摘出锚点 id(在行内标记解析之前,避免与类型里的 & 混淆)
      let anchor = "";
      const protectedLine = protectDslInlineCode(line);
      const am = anchorMatchesInLabel(line, referenced)[0];
      if (am) {
        anchor = am[1];
        anchors.add(anchor);
        line = protectedLine.restore(
          (
            protectedLine.text.slice(0, am.index) + protectedLine.text.slice(am.index + am[0].length)
          ).trimEnd(),
        );
      }
      const item = parseInline(pm?.[1]?.toLowerCase() === "note" ? "> " + line : line);
      const markedType = extractMarkedType(item);
      if (anchor) item.anchor = anchor;
      item.hot ||= hot;
      // `名字 -> 类型`：类型拆为正文后的独立标签
      const protectedType = protectDslInlineCode(item.text);
      const tm = markedType ? null : /\s->\s+(.+)$/.exec(protectedType.text);
      if (tm) {
        item.type = protectedType.restore(tm[1].trim());
        item.text = protectedType.restore(protectedType.text.slice(0, tm.index).trimEnd());
      }
      return {
        item,
        kind,
        line: originalLine.lineNo,
        span: source.lineSpan(originalLine.lineNo - 1),
      };
    });
  };

  const trees = sections.map((section) => ({
    title: section.title,
    entries: buildEntries(section.lines),
    line: section.lineNo,
    span: { start: section.span.start, end: source.lineSpan(section.lines.at(-1).lineNo - 1).end },
  }));
  return validateOwnershipModel({
    title: meta.trim(),
    trees,
    links,
    proses,
    proseSpans,
    span: source.span,
  });
}

/** Relationship validation consumes domain records, never rendered markup. */
export function validateOwnershipModel(model) {
  const fail = (message, line = 1) => {
    const error = new Error(`ownership 第 ${line} 行：${message}`);
    error.dslLine = line;
    throw error;
  };
  if (!model || typeof model.title !== "string" || !model.title.trim()) fail("缺少标题");
  if (!Array.isArray(model.trees) || !model.trees.length) fail("至少需要一条具名 tree 声明");
  const anchors = new Set();
  const visit = (entries) => {
    if (!Array.isArray(entries)) fail("树节点 children 必须为数组");
    for (const entry of entries) {
      if (!entry || !Object.hasOwn(OWN_KINDS, entry.kind)) fail("关系种类无效", entry?.line);
      if (!entry.item || typeof entry.item.text !== "string") fail("关系节点内容不能为空", entry.line);
      if (entry.item.anchor) {
        if (anchors.has(entry.item.anchor)) fail(`重复声明了锚点 "&${entry.item.anchor}"`, entry.line);
        anchors.add(entry.item.anchor);
      }
      visit(entry.children);
    }
  };
  for (const tree of model.trees) {
    if (!tree.title || typeof tree.title.text !== "string") fail("tree 标题无效", tree.line);
    if (!Array.isArray(tree.entries) || !tree.entries.length) fail("ownership tree 不能为空", tree.line);
    visit(tree.entries);
  }
  if (!Array.isArray(model.links)) fail("links 必须为数组");
  for (const edge of model.links) {
    if (!Object.values(OWN_EDGE_KIND).includes(edge.k)) fail("link 关系种类无效", edge.line);
    if (typeof edge.lab !== "string") fail("link 说明无效", edge.line);
    for (const end of [edge.f, edge.t]) {
      if (!anchors.has(end)) fail(`ownership link 引用了不存在的锚点 "&${end}"`, edge.line);
    }
  }
  if (!Array.isArray(model.proses) || model.proses.some((value) => typeof value !== "string"))
    fail("尾注必须保留文本");
  return model;
}
