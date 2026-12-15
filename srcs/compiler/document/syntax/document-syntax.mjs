import {
  parseMarkdownSyntax,
  materializeMarkdownSyntax,
  nativeSyntaxIndex,
  MARKDOWN_SYNTAX,
} from "./markdown-syntax.mjs";
import { reviewMetadataComment } from "../../review/review-metadata.mjs";
import { absolutePoint } from "../../source/bindings/source-position.mjs";
import { readProseInsertion } from "./prose-range.mjs";

// A invocation-owned syntax lease, not a second persistent AST cache. Validation
// may inspect it; lowering consumes it once. A fallback gets a fresh lease.
const leases = new WeakMap();
/** A closed CURRENT prose scope is a lowering lease, not a complete parser
 * checkpoint. Its occurrence order belongs to the admitted compile scope. */
export function createProseInsertionDocumentSyntax(source, token) {
  const plan = readProseInsertion(token, { source });
  if (!plan) throw Error("invalid prose insertion scope");
  const start = plan.row.position.start,
    tree = parseMarkdownSyntax(source.slice(start.offset, plan.row.position.end.offset + plan.delta));
  const move = (node) => {
    if (node.position)
      node.position = {
        start: absolutePoint(node.position.start, start),
        end: absolutePoint(node.position.end, start),
      };
    for (const child of node.children ?? []) move(child);
  };
  move(tree);
  const input = createDocumentSyntax(source);
  leases.get(input).tree = tree;
  return input;
}
/** A closed plain paragraph is parsed from the CURRENT bytes. This is a
 * lowering lease, never a partial native snapshot or a transported proof. */
export function createParagraphDocumentSyntax(source, position) {
  const { start, end } = position ?? {};
  if (
    !Number.isSafeInteger(start?.offset) ||
    !Number.isSafeInteger(end?.offset) ||
    start.offset < 0 ||
    end.offset < start.offset ||
    end.offset > source.length ||
    !Number.isSafeInteger(start.line) ||
    start.line < 1 ||
    start.column !== 1
  )
    throw Error("invalid paragraph syntax range");
  const tree = parseMarkdownSyntax(source.slice(start.offset, end.offset));
  if (
    tree.children.length !== 1 ||
    tree.children[0].type !== "paragraph" ||
    tree.children[0].position.start.offset !== 0 ||
    tree.children[0].position.end.offset !== end.offset - start.offset
  )
    throw Error("paragraph syntax is not a closed unit");
  const move = (node) => {
    if (node.position)
      node.position = {
        start: absolutePoint(node.position.start, start),
        end: absolutePoint(node.position.end, start),
      };
    for (const child of node.children ?? []) move(child);
  };
  move(tree);
  const input = createDocumentSyntax(source);
  leases.get(input).tree = tree;
  return input;
}
export function createDocumentSyntax(source, { syntax, range = null, definitions = [] } = {}) {
  if (typeof source !== "string") throw TypeError("document source must be a string");
  if (syntax && (syntax.grammar !== MARKDOWN_SYNTAX || syntax.source !== source))
    throw Error("Markdown syntax snapshot does not match render input");
  const input = Object.freeze({});
  if (definitions.length && (!range || !syntax))
    throw Error("reference context requires a native syntax scope");
  leases.set(input, {
    source,
    syntax,
    range: range?.slice() ?? null,
    definitions: definitions.slice(),
    tree: null,
    consumed: false,
    selected: new Map(),
  });
  return input;
}
export function readDocumentSyntax(input, source) {
  const lease = leases.get(input);
  if (!lease || lease.source !== source) throw Error("document syntax does not match author input");
  if (lease.consumed) throw Error("document syntax has already been consumed");
  if (!lease.tree) {
    const { syntax, range, definitions } = lease;
    const tree = syntax
      ? materializeMarkdownSyntax(syntax, { lazy: true, range })
      : parseMarkdownSyntax(source);
    for (const ordinal of definitions) {
      const fragment = materializeMarkdownSyntax(syntax, { lazy: true, range: [ordinal, ordinal + 1] });
      if (fragment.children[0]?.type !== "definition") throw Error("invalid reference context");
      tree.children.push(fragment.children[0]);
    }
    lease.tree = tree;
  }
  return lease.tree;
}
/** Read-only analyses select author containers by native structural facts.
 * Selection never consumes the main lowering lease or certifies foreign trees. */
export function readSelectedDocumentSyntax(input, source, types) {
  const lease = leases.get(input);
  if (!lease || lease.source !== source) throw Error("document syntax does not match author input");
  if (lease.consumed) throw Error("document syntax has already been consumed");
  const index = lease.syntax && nativeSyntaxIndex(lease.syntax);
  if (!index || lease.tree) return readDocumentSyntax(input, source);
  const [from, to] = lease.range ?? [0, index.count],
    selected = new Set();
  for (const { ordinal } of index.matching(types, from, to)) selected.add(ordinal);
  if (types.includes("definition")) for (const ordinal of lease.definitions) selected.add(ordinal);
  const children = [];
  for (const ordinal of [...selected].sort((a, b) => a - b)) {
    let fragment = lease.selected.get(ordinal);
    if (!fragment) {
      fragment = materializeMarkdownSyntax(lease.syntax, { lazy: true, range: [ordinal, ordinal + 1] });
      lease.selected.set(ordinal, fragment);
    }
    children.push(...fragment.children);
  }
  return { type: "root", children };
}
export function takeDocumentSyntax(input, source) {
  const tree = readDocumentSyntax(input, source);
  leases.get(input).consumed = true;
  return tree;
}

/** Review metadata is a syntax boundary. Never remove comment-looking strings
 * from code, and never shift author offsets by rewriting the Markdown source. */
export function lowerReviewMetadata(tree, manifest, { showVersion = false } = {}) {
  if (!manifest) return;
  let inserted = false;
  const walk = (parent) => {
    if (!parent.children) return;
    parent.children = parent.children.flatMap((node) => {
      if (reviewMetadataComment(node, parent) === null) {
        walk(node);
        return [node];
      }
      const result = [];
      if (showVersion && !inserted) {
        inserted = true;
        result.push({
          type: "blockquote",
          data: { generated: "review-version" },
          children: [
            {
              type: "paragraph",
              children: [
                { type: "text", value: "版本范围：" },
                { type: "inlineCode", value: manifest.before },
                { type: "text", value: " → " },
                { type: "inlineCode", value: manifest.after },
              ],
            },
          ],
        });
      }
      return result;
    });
  };
  walk(tree);
}
