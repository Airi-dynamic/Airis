import path from "node:path";
import { commandOutputLockName } from "../../../platform/build-lock.mjs";

/** An explicit isolated build slot, not a new source root or evidence root.
 * Its committed generation and browser evidence still require authentication. */
export function documentPublicationOutput(root, primary, name) {
  if (typeof name !== "string" || !name.trim() || name.includes("\\") || name.includes("\0"))
    throw Error("invalid isolated document publication output");
  const parts = (path.isAbsolute(name) ? name.slice(path.parse(name).root.length) : name).split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw Error("non-canonical isolated document output");
  root = path.resolve(root);
  const output = path.resolve(root, name);
  if (output === root || root.startsWith(output + path.sep) || output === path.resolve(root, primary))
    throw Error("document publication cannot address primary or workspace roots");
  return output;
}

/** Same producer lease used by command-build for a non-primary output. */
export function documentPublicationLease(root, cacheRoot, output) {
  return path.join(root, cacheRoot, commandOutputLockName(path.resolve(root, output)));
}
