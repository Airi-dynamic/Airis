import fs from "node:fs";
import { isAlias, parse, parseDocument, visit } from "yaml";
import { configError as fail } from "./config-error.mjs";
// Config consumers derive and mutate their own values. Cache only a private
// clone of successfully validated bytes; every read still observes the file.
const parsed = new Map();
const maximumParsedBytes = 8 * 2 ** 20;
let parsedBytes = 0;
function retainedSize(text, value) {
  let bytes = text.length * 2 + 128;
  const pending = [value];
  while (pending.length && bytes <= maximumParsedBytes) {
    const item = pending.pop();
    if (typeof item === "string") bytes += item.length * 2 + 16;
    else if (!item || typeof item !== "object") bytes += 8;
    else if (ArrayBuffer.isView(item)) bytes += item.byteLength + 32;
    else if (item instanceof Map) {
      bytes += 32 + item.size * 32;
      for (const [key, member] of item) pending.push(key, member);
    } else if (item instanceof Set) {
      bytes += 32 + item.size * 16;
      for (const member of item) pending.push(member);
    } else {
      bytes += 32;
      for (const [key, member] of Object.entries(item)) {
        bytes += key.length * 2 + 32;
        pending.push(member);
      }
    }
  }
  return bytes;
}
function cachedYaml(key) {
  const known = parsed.get(key);
  if (known) {
    parsed.delete(key);
    parsed.set(key, known);
  }
  return known;
}
function rememberYaml(key, value) {
  const bytes = retainedSize(key, value);
  if (bytes > maximumParsedBytes) return;
  parsed.set(key, { value: structuredClone(value), bytes });
  parsedBytes += bytes;
  while (parsedBytes > maximumParsedBytes) {
    const [source, record] = parsed.entries().next().value;
    parsed.delete(source);
    parsedBytes -= record.bytes;
  }
}

/** Index declarations retain their existing parse options. They do not inherit
 * the extra schema restrictions applied to ordinary project configuration. */
export function parseDeclaredYaml(text) {
  const key = "declaration\0" + text,
    known = cachedYaml(key);
  if (known) return structuredClone(known.value);
  const options = { uniqueKeys: true, maxAliasCount: 0 },
    document = parseDocument(text, options);
  // Preserve the library's existing warning and first-error reporting path.
  if (document.errors.length || document.warnings.length) return parse(text, options);
  const value = document.toJS(options);
  rememberYaml(key, value);
  return value;
}
export function readYaml(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
  const key = "configuration\0" + text,
    known = cachedYaml(key);
  if (known) return structuredClone(known.value);
  const document = parseDocument(text, {
    schema: "core",
    uniqueKeys: true,
    maxAliasCount: 0,
    prettyErrors: true,
  });
  if (document.errors.length) fail(file, document.errors.map((error) => error.message).join("; "));
  let alias = false;
  let customTag = false;
  visit(document, (_key, node) => {
    if (isAlias(node) || node?.anchor) alias = true;
    if (node?.tag?.startsWith("!")) customTag = true;
  });
  if (alias) fail(file, "不允许 YAML anchor 或 alias；配置必须在一处明确归属");
  if (customTag) fail(file, "不允许 YAML 自定义标签");
  const value = document.toJS({ maxAliasCount: 0, mapAsMap: false });
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(file, "顶层必须是映射");
  if (!document.warnings.length) rememberYaml(key, value);
  return value;
}
