/** Shared source coordinates and parser-package input identities. */
import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { digest, keyOf } from "../../storage/content-identity.mjs";

/** Map both halves of a surrogate pair to the code point's first UTF-8 byte. */
export function utf8Positions(input) {
  const map = new Uint32Array(input.length + 1);
  let byte = 0;
  for (let i = 0; i < input.length; i++) {
    map[i] = byte;
    const cp = input.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;
    byte += Buffer.byteLength(String.fromCodePoint(cp));
    if (width === 2) map[++i] = map[i - 1];
  }
  map[input.length] = byte;
  return map;
}

/** Keep parser-specific file selection explicit while sharing traversal and hashing. */
export async function parserPackageDigest(base, { subdirectory = "", extensions = [".js", ".json"] } = {}) {
  const files = [];
  async function visit(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = path.join(directory, item.name);
      if (item.isDirectory()) await visit(name);
      else if (item.isFile() && extensions.some((ext) => name.endsWith(ext))) files.push(name);
    }
  }
  await visit(path.join(base, subdirectory));
  files.sort();
  return keyOf(
    await Promise.all(files.map(async (name) => [path.relative(base, name), digest(await readFile(name))])),
  );
}
