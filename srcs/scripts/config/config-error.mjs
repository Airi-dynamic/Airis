import fs from "node:fs";
export function configError(file, message, key = null) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = text.split("\n");
  const needle = key && new RegExp(`^([ \\t]*)${String(key).replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\s*:`);
  const index = needle ? lines.findIndex((line) => needle.test(line)) : -1;
  const line = index < 0 ? 1 : index + 1;
  const column = index < 0 ? 1 : (needle.exec(lines[index])?.[1].length ?? 0) + 1;
  throw new Error(`${file}:${line}:${column}: ${message}`);
}
