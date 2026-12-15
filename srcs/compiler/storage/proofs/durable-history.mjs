/** Durability belongs at the cold-history commit boundary, not every cache write. */
import path from "node:path";
import { open, mkdir, lstat, realpath, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
export async function syncHistoryPath(file) {
  const handle = await open(file, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function makeHistoryDirectory(directory) {
  directory = path.resolve(directory);
  const missing = [];
  let ancestor = directory;
  for (;;) {
    const info = await lstat(ancestor).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info) {
      if (!info.isDirectory() || (await realpath(ancestor)) !== ancestor)
        throw Error("redirected history directory");
      break;
    }
    missing.push(ancestor);
    ancestor = path.dirname(ancestor);
  }
  for (const name of missing.reverse()) {
    await mkdir(name, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(name)).isDirectory() || (await realpath(name)) !== name)
      throw Error("redirected history directory");
    await syncHistoryPath(path.dirname(name));
  }
}
export async function durableHistoryWrite(file, bytes) {
  await makeHistoryDirectory(path.dirname(file));
  const temporary = file + "." + randomUUID() + ".pending";
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, file);
    await syncHistoryPath(path.dirname(file));
  } finally {
    await handle?.close();
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
export async function durableHistoryUnlink(file) {
  await unlink(file);
  await syncHistoryPath(path.dirname(file));
}
