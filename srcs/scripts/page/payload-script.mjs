/**
 * 旁挂载荷的容器格式：内容寻址的 `<sha256>.bin` 里装的不再是裸 gzip 字节，而是
 * 一层可被经典脚本加载的包装 —— 一段 `airiPayload("<base64>")`，base64 包住的还是
 * 同一份 gzip 字节，末行换行只是为了文件以换行结尾。
 *
 * 为什么付这 +33%：产品需要「本地双击打开产物网页」。`file:` 源下浏览器只放行
 * 子资源加载 —— fetch 与 XHR 一律 ERR_FAILED，`<script type="module">` 走 CORS 同样
 * 被拒，只有经典 `<script src>` 能把同目录的文件带进页面（静态标签与运行时注入都
 * 成立，且 `file:` 上不做 MIME 严格检查，`.bin` 后缀照常执行）。base64 是对不可压
 * 字节最便宜的文本编码：base85 只 +25% 但没有标准实现，JS 的 \xNN 转义要 +300%。
 *
 * 包装里刻意不写自己的摘要：文件名必须等于文件内容的 sha256（srcs/ops/upload_to_s3.py
 * 按这个判据决定 immutable 缓存与 --prune 永不删除），而内容含自身摘要没有不动点。
 * 于是脚本只运数据、不运身份，读取端靠调用方手里的文件名认领（浏览器端按
 * document.currentScript 与注入时登记的等待者配对，见 src/client/resources/payloads.ts）。
 *
 * 与 src/client/resources/payloads.ts 是同一个字面量的两端，任一侧单独改动都会让载荷读不回来。
 */
const CALL = "airiPayload";
const PREFIX = `${CALL}("`;
const SUFFIX = '")';

/** gzip 字节 → 旁挂载荷文件的内容。 */
export function wrapPayload(gzipBytes) {
  return Buffer.from(`${PREFIX}${Buffer.from(gzipBytes).toString("base64")}${SUFFIX}\n`, "utf8");
}

/** The same script bytes from a compressed stream. Base64 groups span input
 * chunks; only the final group is padded, exactly as in wrapPayload. */
export async function* wrapPayloadChunks(chunks) {
  yield Buffer.from(PREFIX);
  let tail = Buffer.alloc(0);
  for await (const chunk of chunks) {
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk,
      end = bytes.length - (bytes.length % 3);
    if (end) yield Buffer.from(bytes.subarray(0, end).toString("base64"));
    tail = Buffer.from(bytes.subarray(end));
  }
  if (tail.length) yield Buffer.from(tail.toString("base64"));
  yield Buffer.from(SUFFIX + "\n");
}

/** 旁挂载荷文件的内容 → gzip 字节。读到别的格式必须出声：旧格式或半截文件在这
 *  里静默返回空字节的话，整篇正文会变成空白而构建照样通过。 */
export function unwrapPayload(payload) {
  const text = Buffer.from(payload).toString("utf8").trim();
  if (!text.startsWith(PREFIX) || !text.endsWith(SUFFIX))
    throw Error(`旁挂载荷不是脚本包装格式（应形如 ${CALL}("…")）`);
  return Buffer.from(text.slice(PREFIX.length, -SUFFIX.length), "base64");
}
