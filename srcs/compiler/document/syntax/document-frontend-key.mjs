import { closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
/** Actual semantic imports include the storage port, never the host adapter. */
export function documentFrontendKeys({ root, closure, abi, contentConfig, projectedLock, lock, runtime }) {
  return {
    front: closureKey(
      root,
      closure,
      abi,
      contentConfig,
      ["srcs/package-lock.json", projectedLock ?? lock],
      runtime,
    ),
  };
}
