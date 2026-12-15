import { createHash } from "node:crypto";

/**
 * 源 Markdown → 页内 `data-page-version` 摘要的唯一实现。
 *
 * 页面和源清单用相同的摘要。编译器按源清单核对页面的来源声明。
 */
export function sourceDigest(source) {
  return sourceDigestChunks([String(source ?? "")]);
}

/** Incremental form of the same trim/UTF-8 byte contract. Trailing whitespace
 * stays pending until another non-whitespace chunk proves it is internal. A
 * split surrogate pair is encoded together, exactly as for the joined string. */
export function createSourceDigest() {
  const hash = createHash("sha256");
  let leading = true,
    pending = [],
    high = "",
    closed = false;
  const append = (text) => {
    text = high + text;
    const code = text.charCodeAt(text.length - 1);
    high = code >= 0xd800 && code <= 0xdbff ? text.slice(-1) : "";
    if (high) text = text.slice(0, -1);
    if (text) hash.update(text);
  };
  return {
    update(value) {
      if (closed) throw Error("source digest already finalized");
      let text = String(value);
      if (leading) text = text.trimStart();
      if (!text) return;
      leading = false;
      const content = text.trimEnd();
      if (content) {
        for (const whitespace of pending) append(whitespace);
        pending = [];
        append(content);
      }
      if (content.length < text.length) pending.push(text.slice(content.length));
    },
    digest() {
      if (closed) throw Error("source digest already finalized");
      closed = true;
      if (high) hash.update(high);
      return hash.digest("hex");
    },
  };
}

export function sourceDigestChunks(chunks) {
  const digest = createSourceDigest();
  for (const chunk of chunks) digest.update(chunk);
  return digest.digest();
}
