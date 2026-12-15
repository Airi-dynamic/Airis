import { deserialize, serialize } from "node:v8";
import {
  MARKDOWN_SYNTAX,
  restoreStoredMarkdownSyntax,
  syntaxSnapshotData,
} from "../syntax/markdown-syntax.mjs";

// Only a fresh native parser snapshot can issue a handoff. Positions in this
// generation are absolute; the receiver recovers text and gaps from its own
// authenticated source. The encoded bytes travel over two owned worker ports.
export function packAdmittedSyntax(snapshot, limit) {
  const data = syntaxSnapshotData(snapshot);
  if (!data) return null;
  let bytes;
  try {
    bytes = serialize({
      root: data.root,
      position: data.position,
      identityMeta: data.identityMeta,
      records: Array.from(data.index.entries(), ({ identity, block }) => [identity, block.stored.node]),
    });
  } catch {
    return null;
  }
  if (bytes.byteLength > limit) return null;
  const buffer =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : Uint8Array.from(bytes).buffer;
  return { buffer, grammar: MARKDOWN_SYNTAX, charge: data.charge };
}

export function openAdmittedSyntax(handoff, document, source) {
  if (handoff.grammar !== MARKDOWN_SYNTAX) return null;
  try {
    const { records, ...header } = deserialize(new Uint8Array(handoff.buffer));
    let end = 0;
    const rows = records.map(([identity, node]) => {
      const { position } = node;
      const text = source.slice(position.start.offset, position.end.offset);
      const gap = source.slice(end, position.start.offset);
      end = position.end.offset;
      return { identity, kind: node.type, node, position, text, gap };
    });
    return restoreStoredMarkdownSyntax(document, source, header, rows).snapshot;
  } catch {
    // Disposal or an incompatible handoff leaves the ordinary parser available.
    return null;
  } finally {
    // The dispatch envelope lives until the page is complete. Release its
    // serialized bytes as soon as the native snapshot or fallback takes over.
    handoff.buffer = null;
  }
}
