/** Read-only JDT attached-source preflight. A SourceFile attribute from the
 * authenticated binary, not a guessed outer-class name, selects its source.
 * Missing shaded/generated sources are delivery boundaries, never empty RPCs.
 * Successful preflight still requires JDT text to match frozen bytes exactly. */
import { readFile } from "node:fs/promises";
import { unzipSync } from "fflate";
import { digest } from "../../storage/content-identity.mjs";
export const JDT_SOURCE_ATTACHMENT_COMMAND = "java.project.resolveSourceAttachment";
function mutf8(bytes) {
  const units = [];
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    let value;
    if (a > 0 && a < 128) value = a;
    else if ((a & 224) === 192) {
      const b = bytes[i++];
      if ((b & 192) !== 128) throw Error("invalid class UTF8");
      value = ((a & 31) << 6) | (b & 63);
      if (value < 128 && value !== 0) throw Error("overlong class UTF8");
    } else if ((a & 240) === 224) {
      const b = bytes[i++],
        c = bytes[i++];
      if ((b & 192) !== 128 || (c & 192) !== 128) throw Error("invalid class UTF8");
      value = ((a & 15) << 12) | ((b & 63) << 6) | (c & 63);
      if (value < 2048) throw Error("overlong class UTF8");
    } else throw Error("invalid class UTF8");
    units.push(String.fromCharCode(value));
  }
  return units.join("");
}
export function classSourceFile(input) {
  const bytes = Buffer.from(input);
  let at = 0;
  const take = (n) => {
    if (!Number.isSafeInteger(n) || n < 0 || at + n > bytes.length) throw Error("truncated class file");
    const b = bytes.subarray(at, at + n);
    at += n;
    return b;
  };
  const u1 = () => take(1)[0],
    u2 = () => take(2).readUInt16BE(),
    u4 = () => take(4).readUInt32BE();
  if (u4() !== 0xcafebabe) throw Error("invalid class magic");
  take(4);
  const count = u2(),
    pool = new Array(count);
  for (let i = 1; i < count; i++) {
    const tag = u1();
    if (tag === 1) pool[i] = { tag, bytes: take(u2()) };
    else if (tag === 7) pool[i] = { tag, name: u2() };
    else if ([8, 16, 19, 20].includes(tag)) take(2);
    else if ([3, 4, 9, 10, 11, 12, 17, 18].includes(tag)) take(4);
    else if ([5, 6].includes(tag)) {
      take(8);
      if (++i >= count) throw Error("invalid wide constant");
    } else if (tag === 15) take(3);
    else throw Error("unsupported class constant tag");
  }
  const utf = (i) => {
    if (pool[i]?.tag !== 1) throw Error("invalid class UTF8 reference");
    return mutf8(pool[i].bytes);
  };
  take(2);
  const type = pool[u2()];
  if (type?.tag !== 7) throw Error("invalid class identity");
  const className = utf(type.name);
  take(2);
  take(u2() * 2);
  const skipAttributes = () => {
    for (let n = u2(); n > 0; n--) {
      utf(u2());
      take(u4());
    }
  };
  for (let group = 0; group < 2; group++)
    for (let n = u2(); n > 0; n--) {
      take(6);
      skipAttributes();
    }
  let sourceFile = null;
  for (let n = u2(); n > 0; n--) {
    const name = utf(u2()),
      size = u4();
    if (name === "SourceFile") {
      if (size !== 2 || sourceFile !== null) throw Error("invalid SourceFile attribute");
      sourceFile = utf(u2());
    } else take(size);
  }
  if (at !== bytes.length) throw Error("trailing class bytes");
  if (sourceFile !== null && (!sourceFile || /[\x2f\\\0]/u.test(sourceFile) || !sourceFile.isWellFormed()))
    throw Error("unsafe SourceFile name");
  return { className, sourceFile };
}
function safeEntry(name) {
  if (name.startsWith("/") || name.includes("\\") || name.split("/").some((p) => p === ".." || p === "."))
    throw Error("unsafe attached-source archive");
}
export function javaArchiveSourceIndex(
  binary,
  source,
  { maxFiles = 100000, maxBytes = 512 * 1024 * 1024 } = {},
) {
  const classes = new Map(),
    sources = new Set(),
    versioned = new Set();
  let files = 0,
    total = 0;
  const filter = (file) => {
    safeEntry(file.name);
    if (++files > maxFiles || (total += file.originalSize) > maxBytes)
      throw Error("attached-source archive inventory budget exceeded");
  };
  const buffers = unzipSync(binary, {
    filter: (file) => {
      filter(file);
      const version = /^META-INF\/versions\/\d+\/(.+\.class)$/u.exec(file.name);
      if (version) versioned.add(version[1]);
      return file.name.endsWith(".class") && !file.name.startsWith("META-INF/versions/");
    },
  });
  for (const [entry, bytes] of Object.entries(buffers)) {
    const item = classSourceFile(bytes);
    if (entry !== item.className + ".class") throw Error("binary class identity differs from archive entry");
    const slash = item.className.lastIndexOf("/");
    classes.set(
      entry,
      item.sourceFile === null ? null : item.className.slice(0, slash + 1) + item.sourceFile,
    );
  }
  unzipSync(source, {
    filter: (file) => {
      filter(file);
      if (file.name.endsWith(".java")) sources.add(file.name);
      return false;
    },
  });
  for (const entry of versioned) classes.delete(entry); // Target-selected version requires separate proof.
  return { classes, sources };
}
export function jdtSourcePreflight({ artifacts = [] } = {}) {
  const inventories = new Map(),
    pending = new Map();
  const inspect = async (uri, query) => {
    const url = new URL(uri);
    const parts = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    // JDK/module sources have another protocol form and retain the existing
    // exact-response path. Do not infer attachment ownership from jar basename.
    if (
      url.protocol !== "jdt:" ||
      url.host !== "contents" ||
      parts.length !== 3 ||
      !parts[0].endsWith(".jar")
    )
      return null;
    // JDT JSONUtility.toModel accepts String/JsonElement, not the Map produced
    // for an untyped executeCommand argument by this locked LSP4j transport.
    const result = await query("workspace/executeCommand", {
      command: JDT_SOURCE_ATTACHMENT_COMMAND,
      arguments: [JSON.stringify({ classFileUri: uri })],
    });
    if (!result || result.errorMessage)
      throw Error("JDT source attachment lookup failed: " + (result?.errorMessage ?? "missing response"));
    const a = result.attributes;
    if (!a || typeof a.jarPath !== "string") throw Error("JDT source attachment omitted binary identity");
    const matches = artifacts.filter((item) => a.jarPath.endsWith("/" + item.binary));
    if (matches.length !== 1 || typeof a.sourceAttachmentPath !== "string") return null;
    const artifact = matches[0];
    if (!a.sourceAttachmentPath.endsWith("/" + artifact.source)) return null;
    const key = JSON.stringify([
      a.jarPath,
      a.sourceAttachmentPath,
      artifact.binarySha256,
      artifact.sourceSha256,
    ]);
    if (!inventories.has(key))
      inventories.set(
        key,
        (async () => {
          const [binary, source] = await Promise.all([readFile(a.jarPath), readFile(a.sourceAttachmentPath)]);
          if (digest(binary) !== artifact.binarySha256 || digest(source) !== artifact.sourceSha256)
            throw Error("JDT source attachment differs from frozen artifact");
          return javaArchiveSourceIndex(binary, source);
        })().catch((error) => {
          inventories.delete(key);
          throw error;
        }),
      );
    const inventory = await inventories.get(key),
      classEntry = parts[1].replaceAll(".", "/") + "/" + parts[2];
    safeEntry(classEntry);
    if (!inventory.classes.has(classEntry)) return null; // Multi-release or unknown binding: no guess.
    const entry = inventory.classes.get(classEntry);
    if (
      entry === null ||
      !entry.endsWith(".java") ||
      inventory.sources.has(entry) ||
      [...inventory.sources].some((name) => name.endsWith("/" + entry))
    )
      return null;
    return {
      reason: "attached-source-entry-missing",
      binary: artifact.binary,
      binarySha256: artifact.binarySha256,
      source: artifact.source,
      sourceSha256: artifact.sourceSha256,
      classEntry,
      expectedSourceEntry: entry,
      witness: { method: "workspace/executeCommand", command: JDT_SOURCE_ATTACHMENT_COMMAND, attributes: a },
    };
  };
  return async (uri, query) => {
    if (!artifacts.length || !uri?.startsWith("jdt:")) return null;
    if (!pending.has(uri))
      pending.set(
        uri,
        inspect(uri, query).catch((error) => {
          pending.delete(uri);
          throw error;
        }),
      );
    return pending.get(uri);
  };
}
