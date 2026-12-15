import path from "node:path";
import { lstatSync, readdirSync, realpathSync, chmodSync, unlinkSync, rmdirSync } from "node:fs";
import { setImmediate as yieldIO } from "node:timers/promises";

// These are short, warm metadata operations on an already retired private
// tree. Thread-pool dispatch per entry costs more than the syscall itself.
// Yield between bounded batches so signals and other coordinator work drain.
async function batches(items, operation) {
  for (let start = 0; start < items.length; start += 512) {
    const end = Math.min(items.length, start + 512);
    for (let index = start; index < end; index++) operation(items[index]);
    await yieldIO();
  }
}

/** Dispose only a private generated snapshot, without recursive rm's serial
 * per-file work. Directory levels bound batches and drain before parents
 * retire. Symlinks are unlinked, never traversed. Unexpected new entries make
 * rmdir fail instead of expanding the cleanup scope. This is not a general GC. */
export async function removePrivateTree(directory) {
  if (
    !path.isAbsolute(directory) ||
    path.resolve(directory) !== directory ||
    !/^capture-[A-Za-z0-9-]+$/u.test(path.basename(directory)) ||
    directory.split(path.sep).filter(Boolean).length < 3
  )
    throw Error("not a private snapshot staging tree");
  if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory)
    throw Error("redirected private snapshot staging tree");
  const levels = [],
    leaves = [];
  let level = [directory];
  while (level.length) {
    levels.push(level);
    const next = [];
    await batches(level, (dir) => {
      if (!lstatSync(dir).isDirectory()) throw Error("private snapshot directory changed");
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) next.push(file);
        else leaves.push(file);
      }
    });
    level = next;
  }
  await batches(levels.flat(), (dir) => {
    if (!lstatSync(dir).isDirectory()) throw Error("private snapshot directory changed");
    chmodSync(dir, 0o700);
  });
  await batches(leaves, (file) => unlinkSync(file));
  for (const level of levels.reverse()) await batches(level, (dir) => rmdirSync(dir));
}
