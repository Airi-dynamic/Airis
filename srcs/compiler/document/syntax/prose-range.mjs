/** Current-source observation for insertion of closed plain prose. It owns no
 * complete native snapshot and cannot be recreated by a serialized flag. */
import { parseMarkdownSyntax, isLocallyEditablePlainParagraph } from "./markdown-syntax.mjs";
import { sourceChangeRange } from "../../authoring/maintenance/source-change-range.mjs";
import { absolutePoint } from "../../source/bindings/source-position.mjs";
const proofs = new WeakMap();
const frozen = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
};
export function sourceMeasure(text) {
  let lines = 0,
    column = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13 || c === 10) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      lines++;
      column = 0;
    } else column++;
  }
  return { offset: text.length, lines, column };
}
const isolated = (source, start, end) =>
  (start === 0 || /(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))$/u.test(source.slice(0, start))) &&
  (end === source.length || /^(?:\r\n|\n|\r(?!\n))[ \t]*(?:(?:\r\n|\n|\r(?!\n))|$)/u.test(source.slice(end)));
export async function observeProseInsertion(directory, before, source) {
  const change = sourceChangeRange(before, source);
  if (change.oldEnd !== change.start || source.length <= before.length) return null;
  const row = await directory.containing(change.start);
  if (
    !row ||
    row.kind !== "paragraph" ||
    row.position.start.column !== 1 ||
    change.start !== row.position.start.offset ||
    row.text !== before.slice(change.start, row.position.end.offset) ||
    !isLocallyEditablePlainParagraph(row.text) ||
    !isolated(before, change.start, row.position.end.offset) ||
    row.node.type !== "paragraph" ||
    row.node.children?.length !== 1 ||
    row.node.children[0].type !== "text" ||
    row.node.children[0].value !== row.text
  )
    return null;
  const delta = source.length - before.length,
    end = row.position.end.offset + delta,
    text = source.slice(change.start, end),
    tree = parseMarkdownSyntax(text),
    nodes = tree.children;
  if (
    nodes.length < 2 ||
    nodes[0].position.start.offset !== 0 ||
    nodes.at(-1).position.end.offset !== text.length ||
    nodes.at(-1).children?.[0]?.value !== row.text ||
    !isolated(source, change.start, end)
  )
    return null;
  const identity = directory.header.syntax.identityMeta;
  if (
    identity?.version !== 1 ||
    !Number.isSafeInteger(identity.nextId) ||
    identity.nextId < 1 ||
    !/^b[0-9a-z]+$/u.test(row.identity) ||
    parseInt(row.identity.slice(1), 36) >= identity.nextId
  )
    return null;
  let cursor = 0,
    nextId = identity.nextId;
  const rows = [];
  for (const [i, node] of nodes.entries()) {
    const body = text.slice(node.position.start.offset, node.position.end.offset);
    if (
      node.type !== "paragraph" ||
      node.position.start.column !== 1 ||
      node.children?.length !== 1 ||
      node.children[0].type !== "text" ||
      node.children[0].value !== body ||
      !isLocallyEditablePlainParagraph(body)
    )
      return null;
    const gap = i === 0 ? row.gap : text.slice(cursor, node.position.start.offset);
    if (i && !/^(?:(?:\r\n|\r|\n)[ \t]*){2,}$/u.test(gap)) return null;
    rows.push({
      node,
      text: body,
      gap,
      identity: i === nodes.length - 1 ? row.identity : "b" + (nextId++).toString(36),
      position: {
        start: absolutePoint(node.position.start, row.position.start),
        end: absolutePoint(node.position.end, row.position.start),
      },
    });
    cursor = node.position.end.offset;
  }
  if (!Number.isSafeInteger(nextId)) return null;
  const token = Object.freeze({});
  proofs.set(
    token,
    frozen({
      root: directory.header.root,
      before,
      source,
      row,
      rows,
      delta,
      nextId,
      inserted: rows.length - 1,
      deltaLines: sourceMeasure(source.slice(change.start, change.newEnd)).lines,
    }),
  );
  return token;
}
export function readProseInsertion(token, { before, source, root } = {}) {
  const value = token && proofs.get(token);
  return value &&
    (before === undefined || value.before === before) &&
    (source === undefined || value.source === source) &&
    (root === undefined || value.root === root)
    ? value
    : null;
}
