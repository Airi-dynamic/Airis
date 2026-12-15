/** Stat equality is only a safe shortcut after the timestamp race window. */
import { lstatSync } from "node:fs";
import { fileStamp } from "../../../src/shared/file-stat.mjs";
export { fileStamp };
export const stableTimestamp = (s) =>
  Number((s.mtimeNs > s.ctimeNs ? s.mtimeNs : s.ctimeNs) / 1000000n) < Date.now() - 1000;

/** A missing or non-regular file cannot authenticate a retained cache entry. */
export function observeFileStamp(file) {
  try {
    const stat = lstatSync(file, { bigint: true });
    return stat.isFile() ? { stamp: fileStamp(stat), stable: stableTimestamp(stat) } : null;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}
