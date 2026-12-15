import {
  isSearchOwnerScope,
  scopedSearchOwnerId,
  scopedSearchOwnerParts,
} from "../../../shared/search/search-owner-id.mjs";
import { sequentialPlacementScope } from "../../../shared/wire/shard-placement.mjs";
/** A compact extension of review window ownership. Normal generated IDs are
 * ranges within their native occurrence; authored/review IDs keep exact names. */
type Range = [number, number];
type ScopeRange = [string, number, number];
const parsed = new WeakMap<HTMLElement, { ranges: Range[]; scopes: ScopeRange[]; names: string[] }>();

function owners(root: HTMLElement) {
  let value = parsed.get(root);
  if (!value) {
    const ranges = JSON.parse(root.dataset.windowOwnerRanges ?? "[]");
    const explicitScopes = root.dataset.windowOwnerScopes;
    const sequential = explicitScopes === undefined && sequentialPlacementScope(root.dataset.shardPlacement);
    const scopes = explicitScopes !== undefined ? JSON.parse(explicitScopes) : sequential ? [sequential] : [];
    const names = JSON.parse(root.dataset.windowOwners ?? "[]");
    if (
      !Array.isArray(ranges) ||
      !ranges.every(
        (range) =>
          Array.isArray(range) &&
          range.length === 2 &&
          Number.isSafeInteger(range[0]) &&
          Number.isSafeInteger(range[1]) &&
          range[0] >= 0 &&
          range[1] >= range[0],
      ) ||
      !Array.isArray(scopes) ||
      !scopes.every(
        (range) =>
          Array.isArray(range) &&
          range.length === 3 &&
          isSearchOwnerScope(range[0]) &&
          Number.isSafeInteger(range[1]) &&
          Number.isSafeInteger(range[2]) &&
          range[1] >= 0 &&
          range[2] >= range[1],
      ) ||
      !Array.isArray(names) ||
      !names.every((name) => typeof name === "string")
    )
      throw Error("invalid content shard ownership map");
    value = { ranges, scopes, names };
    parsed.set(root, value);
  }
  return value;
}

export function shardOwns(root: HTMLElement, id: string): boolean {
  const { ranges, scopes, names } = owners(root);
  const match = /^airi-search-(0|[1-9][0-9]*)$/u.exec(id);
  const number = match ? Number(match[1]) : -1;
  if (Number.isSafeInteger(number) && ranges.some(([from, to]) => number >= from && number <= to))
    return true;
  const scoped = scopedSearchOwnerParts(id);
  if (
    scoped &&
    scopes.some(([scope, from, to]) => scope === scoped.scope && scoped.local >= from && scoped.local <= to)
  )
    return true;
  return names.includes(id);
}

/** A development patch rewrote this root's ownership attributes. */
export function forgetShardOwners(root: HTMLElement): void {
  parsed.delete(root);
}

export function* shardOwnerIds(root: HTMLElement): Generator<string> {
  const { ranges, scopes, names } = owners(root);
  for (const [from, to] of ranges) for (let index = from; index <= to; index++) yield `airi-search-${index}`;
  for (const [scope, from, to] of scopes)
    for (let local = from; local <= to; local++) yield scopedSearchOwnerId(scope, local);
  yield* names;
}
