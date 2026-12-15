import { readInlineContent } from "./inline-content";
import { readShardContent } from "./shard-content";
import {
  LogicalRange,
  logicalText,
  isLogicalRangeRef,
  type LogicalRangeRef,
} from "../../logical/logical-range";
import { LogicalAddresses } from "../../logical/logical-addresses";

export type RichHeadingEntry = [string, string, string];
type StoredEntry = [string, string | LogicalRangeRef, string | LogicalRangeRef];
type HeadingDirectory = { range: LogicalRange<StoredEntry>; addresses: LogicalAddresses | null };
const directories = new WeakMap<HTMLElement, HeadingDirectory & { wire: string; base: string }>();

function directory(marker: HTMLElement): HeadingDirectory | null {
  const text = marker.textContent ?? "";
  if (marker.dataset.shardInline === "1" || !text.trim()) return null;
  const base = marker.dataset.compilerBase ?? document.baseURI,
    known = directories.get(marker);
  if (
    known?.wire === text &&
    known.base === base &&
    known.range.root.digest === marker.dataset.shardDigest &&
    known.range.root.file === marker.dataset.shardFile
  )
    return known;
  const wire = JSON.parse(text);
  if (
    wire.version !== 2 ||
    !isLogicalRangeRef(wire.root) ||
    wire.root.digest !== marker.dataset.shardDigest ||
    wire.root.file !== marker.dataset.shardFile
  )
    throw Error("标题目录与页面版本不一致");
  const value = {
    wire: text,
    base,
    range: new LogicalRange<StoredEntry>(wire.root, base),
    addresses: wire.index ? new LogicalAddresses(wire.index, base) : null,
  };
  directories.set(marker, value);
  return value;
}

/** One occurrence, one authenticated path. Legacy single-file catalogues use
 * the same byte-budgeted payload cache; no process-lifetime catalogue map. */
export async function readRichHeadingEntry(
  marker: HTMLElement,
  index: number,
  id: string,
  signal = new AbortController().signal,
): Promise<RichHeadingEntry> {
  signal.throwIfAborted();
  let row: StoredEntry;
  const current = directory(marker);
  if (current) row = await current.range.get(index, signal);
  else {
    const text =
      marker.dataset.shardInline === "1"
        ? await readInlineContent(marker, signal)
        : await readShardContent(
            new URL(marker.dataset.shardFile!, marker.dataset.compilerBase ?? document.baseURI).href,
            marker.dataset.shardDigest!,
            signal,
          );
    const parsed = JSON.parse(text);
    if (parsed.v !== 1 || !Array.isArray(parsed.entries)) throw Error("标题载荷版本不兼容");
    row = parsed.entries[index];
  }
  if (!Array.isArray(row) || row.length !== 3 || row[0] !== id) throw Error(`标题载荷与页面不一致: ${id}`);
  const field = async (value: string | LogicalRangeRef): Promise<string> => {
    if (typeof value === "string") return value;
    if (!isLogicalRangeRef(value)) throw Error("标题文本范围无效");
    const text = new LogicalRange<string>(value, marker.dataset.compilerBase ?? document.baseURI),
      parts: string[] = [];
    for await (const part of logicalText(text, 0, value.extent, signal)) parts.push(part);
    return parts.join("");
  };
  const [markup, fallback] = await Promise.all([field(row[1]), field(row[2])]);
  signal.throwIfAborted();
  return [id, markup, fallback];
}

/** Stable identity lookup works for unmounted headings. Earlier standalone
 * pages have no address tree and retain their original DOM ordinal adapter. */
export async function readRichHeadingsById(
  marker: HTMLElement,
  ids: Iterable<string>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const addresses = directory(marker)?.addresses;
  const locations = addresses
    ? await addresses.getMany(ids, signal)
    : new Map(
        [...ids].flatMap((id): [string, number][] => {
          const heading = marker.ownerDocument.getElementById(id);
          if (!heading?.hasAttribute("data-rich-heading")) return [];
          const ordinal = Number(heading.dataset.richHeading);
          if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw Error("标题位置无效");
          return [[id, ordinal]];
        }),
      );
  const values = new Map<string, string>();
  for (const [id, ordinal] of locations) {
    const entry = await readRichHeadingEntry(marker, ordinal, id, signal);
    values.set(id, entry[1]);
  }
  return values;
}

/** Preview consumers request only their current headings. Logical identities
 * remain the original ids; ordinal is a lookup coordinate, never an identity. */
export async function readRichHeadingSubset(
  marker: HTMLElement,
  headings: Iterable<HTMLElement>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  for (const heading of headings) {
    const index = Number(heading.dataset.richHeading);
    if (!Number.isSafeInteger(index) || index < 0) throw Error("标题位置无效");
    const entry = await readRichHeadingEntry(marker, index, heading.id, signal);
    values.set(entry[0], entry[1]);
  }
  return values;
}
