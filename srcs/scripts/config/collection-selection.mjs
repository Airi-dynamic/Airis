import { isCollectionId } from "./collection-id.mjs";

/** Exact directory prefixes, not globs: team excludes team/main but
 * never other/main or team-api. Explicit selectors restore only their scope. */
export function validateCollectionExclusions(value = []) {
  if (!Array.isArray(value) || value.some((id) => !isCollectionId(id)))
    throw Error("collections.excludeDefault 必须是安全的集合目录路径数组");
  if (new Set(value).size !== value.length) throw Error("collections.excludeDefault 不得重复");
  return value;
}

const below = (id, prefix) => id === prefix || id.startsWith(prefix + "/");

export function collectionIncluded(id, { excluded = [], explicit = [] } = {}) {
  return !excluded.some((prefix) => below(id, prefix)) || explicit.some((prefix) => below(id, prefix));
}

export function selectCollections(ids, options = {}) {
  return ids.filter((id) => collectionIncluded(id, options));
}
