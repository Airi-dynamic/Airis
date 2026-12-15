import { scopedSearchOwnerParts } from "../search/search-owner-id.mjs";
import { compactShardPlacement, sequentialPlacementScope } from "./shard-placement.mjs";
/** One placeholder encoding for freshly packed and inherited unit payloads. */
const jsonAttribute = (value) =>
  JSON.stringify(value)
    .replaceAll("&", "&amp;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
export const shardEstimatedHeight = ({ estimatedHeight, bytes }) =>
  Math.max(120, Math.round(Number.isFinite(estimatedHeight) ? estimatedHeight : bytes / 36));
export function shardPlaceholderAttributes({
  id,
  placement = [],
  visibility = [],
  owners = [],
  hasDiagram = false,
  estimatedHeight,
  bytes,
}) {
  if (!/^airi-shard-(0|[1-9][0-9]*)$/u.test(id) || !Number.isSafeInteger(bytes) || bytes < 0)
    throw Error("invalid shard occurrence");
  const ranges = [],
    scopes = [],
    namedOwners = [];
  for (const owner of owners) {
    const scoped = scopedSearchOwnerParts(owner);
    if (scoped) {
      const last = scopes.at(-1);
      if (last && last[0] === scoped.scope && scoped.local >= last[1] && scoped.local <= last[2] + 1)
        last[2] = Math.max(last[2], scoped.local);
      else scopes.push([scoped.scope, scoped.local, scoped.local]);
      continue;
    }
    const match = /^airi-search-(0|[1-9][0-9]*)$/u.exec(owner),
      number = match ? Number(match[1]) : -1;
    if (!Number.isSafeInteger(number) || number < 0) {
      namedOwners.push(owner);
      continue;
    }
    const last = ranges.at(-1);
    if (last && number >= last[0] && number <= last[1] + 1) last[1] = Math.max(last[1], number);
    else ranges.push([number, number]);
  }
  const encoded = placement.length ? compactShardPlacement(placement) : null;
  const sequential = sequentialPlacementScope(encoded);
  const implicitScope =
    sequential && scopes.length === 1 && scopes[0].every((value, i) => value === sequential[i]);
  return [
    `id="${id}"`,
    'class="content-shard"',
    "data-shard",
    "data-search-window",
    ...(encoded ? [`data-shard-placement='${jsonAttribute(encoded)}'`] : []),
    ...(visibility.length
      ? [`data-window-search-visibility='${jsonAttribute({ v: 2, trees: visibility })}'`]
      : []),
    ...(!implicitScope && (scopes.length || sequential)
      ? [`data-window-owner-scopes='${JSON.stringify(scopes)}'`]
      : []),
    ...(ranges.length ? [`data-window-owner-ranges='${JSON.stringify(ranges)}'`] : []),
    ...(namedOwners.length ? [`data-window-owners='${jsonAttribute(namedOwners)}'`] : []),
    ...(hasDiagram ? ["data-shard-has-diagram"] : []),
    `data-shard-bytes="${bytes}"`,
    `style="min-height:${shardEstimatedHeight({ estimatedHeight, bytes })}px"`,
  ];
}

/** Reserve the application viewport and its reader header. */
export function inlineAppShardEstimatedHeight(content) {
  if (!content.includes('data-inline-app-height="')) return undefined;
  let height = 0;
  const remainder = content.replace(
    /<section\b[^>]*\bdata-inline-app-height="(\d+)"[^>]*>[\s\S]*?<\/section>/gu,
    (_, value) => {
      height += Number(value) + 40; // reader header
      return "";
    },
  );
  return height ? height + Buffer.byteLength(remainder) / 36 : undefined;
}
