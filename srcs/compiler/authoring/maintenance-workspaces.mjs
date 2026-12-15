/** Workspaces remain discoverable after their last maintenance request drains. */
import path from "node:path";
import { readdir, readFile, realpath, lstat } from "node:fs/promises";
import { sha } from "../storage/cache/disk-lifecycle.mjs";
import { durableHistoryWrite, makeHistoryDirectory } from "../storage/proofs/durable-history.mjs";

export async function registerMaintenanceWorkspace(directory, root) {
  root = await realpath(root);
  const base = path.join(directory, "maintenance-workspaces");
  await makeHistoryDirectory(base);
  await durableHistoryWrite(path.join(base, sha(root) + ".json"), JSON.stringify({ version: 1, root }));
}

export async function maintenanceWorkspaces(
  directory,
  { onError = (file, error) => console.warn(`[maintenance] ${file}: ${error.message}`) } = {},
) {
  const base = path.join(directory, "maintenance-workspaces"),
    roots = [];
  for (const name of await readdir(base).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    if (/^[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.pending$/u.test(name)) continue;
    const file = path.join(base, name);
    try {
      if (
        !/^[a-f0-9]{64}\.json$/u.test(name) ||
        !(await lstat(file)).isFile() ||
        (await realpath(file)) !== file
      )
        throw Error("invalid maintenance workspace registration");
      const row = JSON.parse(await readFile(file, "utf8"));
      if (
        row.version !== 1 ||
        typeof row.root !== "string" ||
        !path.isAbsolute(row.root) ||
        path.resolve(row.root) !== row.root ||
        name !== sha(row.root) + ".json"
      )
        throw Error("invalid maintenance workspace identity");
      const current = await realpath(row.root).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (current === row.root) roots.push(current);
    } catch (error) {
      if (error.code !== "ENOENT") onError(file, error);
    }
  }
  return roots;
}
