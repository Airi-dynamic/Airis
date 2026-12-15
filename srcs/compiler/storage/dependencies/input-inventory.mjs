import path from "node:path";

/** A completed directory enumeration is also negative input evidence. Excluded
 * paths and paths outside these roots still require filesystem checks. Callers
 * replace this view after each fresh inventory/hash pass. */
export class InputInventory {
  constructor() {
    this.directories = new Map();
  }
  add(directory, files) {
    this.directories.set(path.resolve(directory), new Set(files));
  }
  owner(file) {
    for (const [directory, files] of this.directories) {
      if (file === directory) return files;
      if (!file.startsWith(directory + path.sep)) continue;
      const parts = file.slice(directory.length + 1).split(path.sep);
      if (
        parts.every(
          (part) => part && !part.startsWith(".") && part !== "node_modules" && !part.includes(".test."),
        )
      )
        return files;
    }
    return null;
  }
  covers(file) {
    return this.owner(file) !== null;
  }
  digest(file, records) {
    const files = this.owner(file);
    if (!files) return undefined;
    if (!files.has(file)) return null;
    return records[file]?.hash;
  }
}
