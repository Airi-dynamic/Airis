import type { LogicalDocument, LogicalLayoutRecord } from "../logical-document";
import type { LogicalRangeRef } from "../logical-range";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { prepareLogicalHeadings } from "./logical-heading-presentation";
import { createLogicalDOMRecipes } from "../logical-dom-recipes";

export type PresentationTextRecipe = { context: LogicalRangeRef } & (
  | { fragments: LogicalRangeRef }
  | { text: LogicalRangeRef }
  | { nodes: LogicalRangeRef }
  | { delivery: LogicalRangeRef; slice: { from: number; to: number } }
);
type Context = {
  key: string;
  type?: "shard";
  tag: string;
  namespace?: string;
  attributes: { name: string; value: string; namespace?: string; prefix?: string }[];
  parent: LogicalRangeRef | null;
};
/** These are placed presentation fragments, not normalized search strings.
 * A bounded batch shares its producer-supplied ancestor/control shells. No
 * document traversal or component setup is needed. Slice recipes reuse the
 * original authenticated delivery and exact owner placement. */
export async function preparePresentationText(
  source: LogicalDocument,
  records: LogicalLayoutRecord[],
  signal: AbortSignal,
): Promise<HTMLElement> {
  const elements = new Map<string, Element>(),
    budget = createReaderTaskBudget(signal);
  let root: HTMLElement | undefined;
  const { field, content, setAttributes, markupFor, parseMarkup, prepareNodes } = createLogicalDOMRecipes(
    source,
    signal,
  );
  const context = async (ref: LogicalRangeRef): Promise<Element> => {
    const known = elements.get(ref.digest);
    if (known) return known;
    const pause = budget();
    if (pause) await pause;
    const value: Context = JSON.parse(await field(ref));
    const parent = value.parent ? await context(value.parent) : null;
    if (!parent && source.manifest.version === 2) {
      if (!root) {
        const article = await source.read(source.manifest.root, signal),
          node = document.createElementNS(article.namespace ?? "http://www.w3.org/1999/xhtml", article.tag!);
        if (!(node instanceof HTMLElement) || node.localName !== "article")
          throw Error("呈现文本上下文与正文不一致");
        setAttributes(node, await source.attributes(article, signal));
        node.setAttribute("data-logical-node", article.key);
        root = node;
      }
      elements.set(ref.digest, root);
      return root;
    }
    const node = document.createElementNS(value.namespace ?? "http://www.w3.org/1999/xhtml", value.tag);
    setAttributes(node, value.attributes);
    if (value.type === "shard" && source.manifest.version === 2) {
      const placed = await source.node(value.key, signal);
      if (placed.type !== "shard") throw Error("呈现文本分片与正文类型不一致");
      node.id = "airi-shard-" + placed.shard;
    }
    node.setAttribute("data-logical-node", value.key);
    if (parent) content(parent).append(node);
    else {
      if (root || !(node instanceof HTMLElement) || node.localName !== "article")
        throw Error("呈现文本上下文与正文不一致");
      root = node;
    }
    elements.set(ref.digest, node);
    return node;
  };
  for (const record of records) {
    signal.throwIfAborted();
    const recipe = record.presentationText!;
    const parent = await context(recipe.context);
    if ("text" in recipe) {
      content(parent).append(document.createTextNode(await field(recipe.text)));
      continue;
    }
    content(parent).append(
      "nodes" in recipe
        ? (await prepareNodes(recipe.nodes))!
        : parseMarkup(await markupFor(recipe), record.key),
    );
  }
  if (!root) throw Error("呈现文本缺少正文上下文");
  await prepareLogicalHeadings(source, root, signal);
  return root;
}

/** Common inline contexts need their actual CSS visibility/whitespace rules,
 * but no line boxes or figure layout. Unknown formatting stays native. */
export function inlinePresentationText(root: HTMLElement): string | undefined {
  let result = "",
    space = false;
  const append = (text: string, preserve: boolean) => {
    if (preserve) {
      if (space && result && !result.endsWith("\n")) result += " ";
      space = false;
      result += text;
      return;
    }
    for (const part of text.split(/([\t\n\r\f ]+)/u)) {
      if (!part) continue;
      if (/^[\t\n\r\f ]+$/u.test(part)) {
        space = true;
        continue;
      }
      if (space && result && !result.endsWith("\n")) result += " ";
      space = false;
      result += part;
    }
  };
  const visit = (node: HTMLElement, first = false): boolean => {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.contentVisibility === "hidden") return true;
    // CSS segment-break transformation depends on surrounding script (for
    // example wrapped CJK text). Let the browser handle those contexts.
    if (
      ["normal", "nowrap"].includes(style.whiteSpace) &&
      /[\r\n]/u.test(node.textContent ?? "") &&
      /[^\x00-\x7f]/u.test(node.textContent ?? "")
    )
      return false;
    if (
      style.textTransform !== "none" ||
      !["normal", "nowrap", "pre", "pre-wrap", "break-spaces"].includes(style.whiteSpace)
    )
      return false;
    if (!first && !["inline", "contents"].includes(style.display)) return false;
    if (
      [
        "img",
        "svg",
        "canvas",
        "input",
        "textarea",
        "select",
        "iframe",
        "video",
        "audio",
        "ruby",
        "rt",
      ].includes(node.localName)
    )
      return false;
    if (node.localName === "br") {
      space = false;
      result += "\n";
      return true;
    }
    for (const child of node.childNodes) {
      if (child instanceof HTMLElement) {
        if (!visit(child)) return false;
      } else if (child instanceof Text && style.visibility === "visible")
        append(child.data, !["normal", "nowrap"].includes(style.whiteSpace));
      else if (child.nodeType !== Node.COMMENT_NODE && !(child instanceof Text)) return false;
    }
    return true;
  };
  return visit(root, true) ? result : undefined;
}
