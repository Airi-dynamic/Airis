import { readFile } from "node:fs/promises";
import path from "node:path";
import { keyOf, digest } from "../../../compiler/storage/content-identity.mjs";
import { relativeModuleSpecifiers, clientCssSpecifiers } from "../../../platform/module-specifiers.mjs";

import { clientDependencyCandidates } from "../../../platform/module-resolution.mjs";

export const clientInputDigest = (value) => value?.hash ?? (value ? digest(value) : null);

/** Each declared input (including plugin templates/assets) is read once per
 * invocation. Virtual module producers declare their concrete entry points. */
export async function clientInputGraph(entries, { read = readFile } = {}) {
  const inputs = new Map(),
    pending = [...new Set(entries.map((file) => path.resolve(file)))];
  while (pending.length) {
    const file = pending.pop();
    if (inputs.has(file)) continue;
    let bytes;
    try {
      bytes = await read(file);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) throw error;
      bytes = null;
    }
    inputs.set(file, bytes);
    if (!bytes) continue;
    const ext = path.extname(file);
    const specifiers = [];
    if (/\.[cm]?[jt]sx?$/.test(ext))
      specifiers.push(...relativeModuleSpecifiers(bytes.toString("utf8"), file));
    if (ext === ".css") specifiers.push(...clientCssSpecifiers(bytes.toString("utf8")));
    for (const specifier of specifiers) {
      if (specifier.startsWith("/"))
        throw Error(`absolute client asset dependency requires explicit handling: ${specifier}`);
      const target = path.resolve(path.dirname(file), specifier.split(/[?#]/)[0]);
      pending.push(...clientDependencyCandidates(target));
    }
  }
  return new Map([...inputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function clientGraphKey(root, inputs, parameters) {
  return keyOf(
    "client-input-graph/1",
    parameters,
    [...inputs].map(([file, bytes]) => [path.relative(root, file), clientInputDigest(bytes)]),
  );
}
