/** All cooperating workspaces reserve bytes against the same filesystem. */
import path from "node:path";
import fs from "node:fs/promises";
import { alive } from "../storage/cache/storage-lifecycle.mjs";
import { hostResourceDirectory } from "../execution/resources/host-resource-state.mjs";
export async function volumeReservationDirectory(cache, resourceDirectory = hostResourceDirectory()) {
  const source = await fs.realpath(cache),
    volume = String((await fs.lstat(source)).dev);
  resourceDirectory = path.resolve(resourceDirectory);
  const directory = path.join(resourceDirectory, "volumes", volume, "disk");
  for (const folder of [
    resourceDirectory,
    path.join(resourceDirectory, "volumes"),
    path.dirname(directory),
    directory,
  ]) {
    await fs.mkdir(folder, { recursive: true });
    if (!(await fs.lstat(folder)).isDirectory() || (await fs.realpath(folder)) !== folder)
      throw Error("redirected volume resource directory");
  }
  return { directory, volume };
}
export async function readVolumeReservations(directory, { prune = false } = {}) {
  const rows = [];
  for (const name of await fs.readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(directory, name);
    try {
      const info = await fs.lstat(file);
      if (!info.isFile() || (await fs.realpath(file)) !== file) throw Error("redirected disk reservation");
      const value = JSON.parse(await fs.readFile(file, "utf8"));
      if (value.abi !== "disk-reservation/1" || !Number.isSafeInteger(value.bytes) || value.bytes < 0)
        throw Error("invalid disk reservation");
      const active = await alive(value.owner);
      if (!active && prune) await fs.unlink(file);
      else rows.push({ ...value, file, active });
    } catch (error) {
      // Owners release unique reservation files without taking the admission
      // lock. A vanished row contributes no debt, at any read/prune boundary.
      if (error.code !== "ENOENT") throw error;
    }
  }
  return rows;
}
