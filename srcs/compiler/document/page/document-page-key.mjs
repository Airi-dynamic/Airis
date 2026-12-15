import { closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
/** Every reachable page transform and its storage contract is an exact input. */
export function documentPageKey({ root, closure, contentConfig, lock, runtime }) {
  return closureKey(root, closure, "document-page-driver/v2", contentConfig, lock, runtime);
}
