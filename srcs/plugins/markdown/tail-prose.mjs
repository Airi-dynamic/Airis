import { htmlOutput } from "../../src/shared/wire/web-output.mjs";
/**
 * Render the optional prose that follows a custom DSL's graphic body.
 *
 * The wrapper is deliberately part of the shared contract: renderers must put
 * it next to, never inside, their horizontally scrollable canvas.  Otherwise a
 * diagram's restored scrollLeft also shifts the explanatory text underneath
 * the custom block's left accent stripe.
 */
export function renderTailProse(proses, renderInline, out = htmlOutput) {
  const items = [];
  for (const prose of proses ?? []) {
    const raw = typeof prose === "string" ? prose : (prose.text ?? "");
    const trimmed = raw.trim();
    if (!trimmed || trimmed === ">") continue;
    const indentMatch = /^([ \t]*)(.*)$/u.exec(raw);
    let level = 0;
    for (const character of indentMatch[1]) level += character === "\t" ? 2 : 1;
    level = Math.floor(level / 2);
    const body = indentMatch[2].trim();
    const bulletMatch = /^[-*]\s+(.+)$/u.exec(body);
    items.push(
      bulletMatch ? { level, bullet: true, text: bulletMatch[1] } : { level, bullet: false, text: body },
    );
  }

  if (!items.length) return out.join([]);

  const renderList = (nodes) =>
    out.element(
      "ul",
      { class: "sc-prose-list" },
      nodes.map((node) =>
        out.element("li", {}, [
          renderInline(node.text),
          node.children.length ? renderList(node.children) : null,
        ]),
      ),
    );
  const output = [];
  let roots = [];
  let stack = [];
  const flushList = () => {
    if (roots.length) output.push(renderList(roots));
    roots = [];
    stack = [];
  };

  for (const item of items) {
    if (!item.bullet) {
      flushList();
      output.push(out.element("div", { class: "sc-prose" }, [renderInline(item.text)]));
      continue;
    }
    while (stack.length && stack[stack.length - 1].level >= item.level) stack.pop();
    const node = { text: item.text, children: [] };
    if (stack.length) stack[stack.length - 1].node.children.push(node);
    else roots.push(node);
    stack.push({ level: item.level, node });
  }
  flushList();

  return out.element("div", { class: "cb-tail-prose", role: "note" }, output);
}
