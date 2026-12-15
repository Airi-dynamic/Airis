/** Shared DSL lexical and hierarchy rules. Presentation imports these rules, never the reverse. */
import { protectDslInlineCode } from "./dsl-code-spans.mjs";
import { annotationsFromInline } from "./dsl-annotation-model.mjs";
export function parseInline(raw) {
  /* DSL control markers are only meaningful outside inline code. Protect code
     spans before reading @source / // / => so snippets such as `a || b`,
     `user@host` and `x => y` remain literal content. Matrix validates the
     delimiters strictly; older DSLs retain their existing permissive input. */
  const protectedCode = protectDslInlineCode(raw.trim());
  const restoreInlineCodes = protectedCode.restore;
  let text = protectedCode.text;
  // Mark only source-removal seams: author whitespace elsewhere (especially
  // code spans) must not be globally rewritten for punctuation cleanup.
  let sourceGap = "\uE002";
  while (text.includes(sourceGap)) sourceGap += "\uE002";
  let note = "";
  let loc = "";
  let file = "";
  /** @type {{file:string,loc:string}[]} */
  const tags = [];
  let ret = "";
  let hot = false;
  let kind = "code";
  let bullet = false;
  let peer = "";
  let rpc = "";
  let rpcFrom = "";
  let rpcTo = "";
  let rpcDirection = "";

  const pushTag = (token, explicitLoc = "") => {
    // A repeated L-prefixed range is still part of the same citation.
    // Normalize its delimiter, never leave later ranges in reader prose.
    token = token.replace(/\s+(?=L\d)/gu, ",");
    const ci = token.indexOf(":");
    let f = "",
      l = explicitLoc;
    if (ci > 0) {
      f = token.slice(0, ci);
      l ||= token.slice(ci + 1);
    } else if (/^L?\d/u.test(token)) {
      l ||= token;
    } else {
      f = token;
    }
    tags.push({ file: f, loc: l });
  };

  /* 自然语言经常把依据写成函数/类型后的括号注释：
   *   Catalog(@catalog.cpp:L12-15 异步读取书目)
   * 旧解析器只接受空格后的 @，这类内容会整段泄露到标签。只有括号内容以
   * “源码样式 token”开头时才摘取，避免误把 node@host、@msg 等业务值当
   * 成定位。括号里定位后的文字成为 hover 注释，不再撑大常驻标签。 */
  const annotationNotes = [];
  const extractBracketedSource = (input, pattern) =>
    input.replace(pattern, (whole, inner) => {
      const value = inner.trim();
      const match = /^@([^\s@,，;；)）\]】]+)(.*)$/u.exec(value);
      if (!match) return whole;
      let token = match[1];
      let tail = match[2].trim();
      const sourceLike = /^L?\d/u.test(token) || /[/.]/u.test(token) || /:L?\d/u.test(token);
      if (!sourceLike) return whole;
      let explicitLoc = "";
      if (!token.includes(":")) {
        const locMatch = /^L?\d+(?:-L?\d+)?(?:[,/]L?\d+(?:-L?\d+)?)*(?:\s+|$)/u.exec(tail);
        if (locMatch) {
          explicitLoc = locMatch[0].trim();
          tail = tail.slice(locMatch[0].length).trim();
        }
      }
      pushTag(token, explicitLoc);
      tail = tail.replace(/^[,，;；·—\-/:]+\s*/u, "").trim();
      if (tail) annotationNotes.push(tail);
      return sourceGap;
    });
  text = extractBracketedSource(text, /\((@[^()\n]+)\)/gu);
  text = extractBracketedSource(text, /（(@[^（）\n]+)）/gu);
  text = extractBracketedSource(text, /\[(@[^[\]\n]+)\]/gu);
  text = extractBracketedSource(text, /【(@[^【】\n]+)】/gu);

  // 循环摘取全部 @路标（同一行可有多处 @file:Lx）。连续来源既允许
  // `@a.cpp:L1 @b.cpp:L2`，也允许自然书写的 `@a.cpp:L1,@b.cpp:L2`；
  // 逗号只充当路标分隔符，不得混进前一项的行号，也不得让整串回流正文。
  // Locators stop at coordinates, including next to Chinese prose or code.
  const TAG_RE =
    /(?:^|\s|[,，;；](?=@)|(?<=\uE001)|(?<=[)）])(?=@[^\s@:，；。！？、;()（）[\]【】\uE000\uE001]+:L?\d))@((?:[^\s@:，；。！？、;()（）[\]【】\uE000\uE001]+:)?L?\d+(?:-L?\d+)?(?:[,/]L?\d+(?:-L?\d+)?)*(?:\s+L\d+(?:-L?\d+)?)*|[^\s@:，；。！？、;,()（）[\]【】\uE000\uE001]+)(?=\s|$|[@,:：，;；。！？、)）\]】}\uE000])/gu;
  const sourceMatches = [...text.matchAll(TAG_RE)];
  for (const lm of sourceMatches) {
    pushTag(lm[1]);
  }
  // 摘除全部 @路标，还原正文
  if (tags.length) {
    text = text
      .replace(TAG_RE, sourceGap)
      .replace(new RegExp(sourceGap + "[ \t]*[,，;；][ \t]*(?=" + sourceGap + ")", "gu"), sourceGap)
      .replace(new RegExp("[ \t]*(?:" + sourceGap + "[ \t]*)+", "gu"), (gap, offset, input) => {
        const left = input[offset - 1] ?? "";
        const right = input[offset + gap.length] ?? "";
        // A removed citation is not a word or a line-break opportunity before
        // closing punctuation. Adjacent ordinary words still need separation.
        return !left || !right || /[)）\]】,，;；。！？、:：]/u.test(right) || /[(（[【]/u.test(left)
          ? ""
          : " ";
      })
      .replace(/\s+/g, " ")
      .trim();
    file = tags[0].file;
    loc = tags[0].loc;
  }
  const nm = /(?:^|\s)\/\/\s?(.*)$/.exec(text);
  if (nm) {
    note = nm[1].trim();
    text = text.slice(0, nm.index).trimEnd();
  }
  if (annotationNotes.length) {
    note = [...annotationNotes, note].filter(Boolean).join("；");
  }
  const rm = /(?:^|\s)=>\s+(.+)$/.exec(text);
  if (rm) {
    ret = rm[1].trim();
    text = text.slice(0, rm.index).trimEnd();
  }
  // Each endpoint names its operation and process; the arrow states direction.
  const rpcAt = /(?:^|\s)>>\s+/u.exec(text);
  if (rpcAt) {
    const value = text.slice(rpcAt.index + rpcAt[0].length).trim();
    const match = /^\[([^\]\n]+)\]\s+(.+?)\s+(<->|->|<-)\s+\[([^\]\n]+)\]\s+(.+)$/u.exec(value);
    if (!match)
      throw new Error("RPC 必须写成 >> [本端身份] RPC名 -> [对端身份] handler名；方向可用 ->、<-、<->");
    [, rpcFrom, rpc, rpcDirection, rpcTo, peer] = match.map((value) => value.trim());
    if (![rpcFrom, rpc, rpcTo, peer].every(Boolean)) throw new Error("RPC 两端的身份和操作名均不能为空");
    text = text.slice(0, rpcAt.index).trimEnd();
  }
  if (text.includes("★")) {
    hot = true;
    text = text.replace(/★\s*/g, "").trim();
  }
  if (text.startsWith("! ")) {
    hot = true;
    text = text.slice(2).trim();
  }
  if (text.startsWith("> ")) {
    kind = "prose";
    text = text.slice(2).trim();
    const bm = /^[-*]\s+/.exec(text);
    if (bm) {
      bullet = true;
      text = text.slice(bm[0].length).trim();
    }
  } else if (text.startsWith("? ")) {
    kind = "cond";
    text = text.slice(2).trim();
  }
  text = restoreInlineCodes(text);
  note = restoreInlineCodes(note);
  ret = restoreInlineCodes(ret);
  peer = restoreInlineCodes(peer);
  rpc = restoreInlineCodes(rpc);
  const item = {
    text,
    note,
    loc,
    file,
    ret,
    hot,
    kind,
    bullet,
    peer,
    rpc,
    rpcFrom: restoreInlineCodes(rpcFrom),
    rpcTo: restoreInlineCodes(rpcTo),
    rpcDirection,
    tags,
  };
  return { ...item, annotations: annotationsFromInline(item) };
}

export function indentLevel(line) {
  const m = /^[\t ]*/.exec(line)[0];
  let units = 0;
  for (const ch of m) units += ch === "\t" ? 2 : 1;
  return Math.floor(units / 2);
}

export function parseIndentTree(text) {
  const root = [];
  const stack = [{ level: -1, children: root }];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === ">") continue; // 裸 > = 空 prose 行（视觉分隔），不构成节点
    const level = indentLevel(line);
    const node = { line: trimmed, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push({ level, children: node.children });
  }
  return root;
}

export function mapTree(nodes, mapFn) {
  return nodes.map((n) => ({
    ...mapFn(n),
    children: mapTree(n.children, mapFn),
  }));
}

export function extractMarkedType(item) {
  const protectedCode = protectDslInlineCode(item.text);
  const match = /^(.*?)\s+\[type="([^"]+)"\]\s*$/u.exec(protectedCode.text);
  if (!match) return false;
  item.text = protectedCode.restore(match[1].trimEnd());
  item.type = protectedCode.restore(match[2].trim());
  if (!item.text || !item.type) throw new Error('树节点的 [type="…"] 必须同时包含正文和非空类型');
  return true;
}
