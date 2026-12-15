import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
export const hostResourceDirectory = () =>
  process.env.AIRI_DOCS_RESOURCE_STATE ??
  path.join(os.homedir(), ".local/state/airi-docs/resources", os.hostname());

// Blog builds refresh their compiler inputs in place, omit srcs/tools and
// must not own the lifetime of a host-wide process. Only the two fixed
// staging locations may resolve the producing project's tool directory.
export function hostMaintenanceTool(name) {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const owner = path.resolve(root, "../../..");
  for (const work of ["blog-work", "blog-preview-work"]) {
    const workspace = path.join(owner, ".cache/site", work);
    if (path.resolve(root) !== workspace) continue;
    const script = path.join(owner, "srcs/tools", name);
    if (realpathSync(workspace) !== workspace || realpathSync(script) !== script)
      throw Error("redirected blog maintenance owner");
    return script;
  }
  return path.join(root, "srcs/tools", name);
}

export function hostAccountName() {
  try {
    return os.userInfo().username;
  } catch (error) {
    // A container can use a numeric UID without an entry in its passwd file.
    if (error.code === "ERR_SYSTEM_ERROR" && error.info?.code === "ENOENT") return null;
    throw error;
  }
}
