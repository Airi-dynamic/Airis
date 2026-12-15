import { existsSync } from "node:fs";
import path from "node:path";
import { COLLECTION_CONFIG_NAME, loadCollectionConfig } from "../config-runtime.mjs";

export function readCollectionSearch(directory, ascend = false) {
  let current = path.resolve(directory);
  while (true) {
    const file = path.join(current, COLLECTION_CONFIG_NAME);
    if (existsSync(file)) {
      const config = loadCollectionConfig(current);
      if (
        config.search !== undefined &&
        (!config.search || typeof config.search !== "object" || Array.isArray(config.search))
      )
        throw Error(`${file}: search 必须是对象`);
      for (const key of Object.keys(config.search ?? {}))
        if (key !== "includeInSite") throw Error(`${file}: search.${key} 是未知字段`);
      const include = config.search?.includeInSite;
      if (include !== undefined && typeof include !== "boolean")
        throw Error(`${file}: search.includeInSite 必须是布尔值`);
      return { includeInSite: include ?? true };
    }
    const parent = path.dirname(current);
    if (!ascend || parent === current) return { includeInSite: true };
    current = parent;
  }
}
