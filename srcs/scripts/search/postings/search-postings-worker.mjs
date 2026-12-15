/** 倒排段的分片计算：一段**连续** record 区间的偏倒排表。
 *
 * 为什么连续区间可以直接拼接、不需要归并排序：倒排段跑在 `records` 重编号之后，
 * 那时 `r.id` 恒等于数组下标，于是串行实现按升序遍历、每个键的 id 列表天然升序。
 * 把区间切成 [0,a) [a,b) [b,c) …，第 k 片里任何 id 都小于第 k+1 片里任何 id ——
 * 按片序拼接每个键的列表，结果与串行**逐项相同**。顺序在这里是正确性判据而不是美观：
 * id 列表进 packPostings 做差分变长编码，次序一变整份索引的字节就变。
 *
 * 「算哪些键」只有这一份实现（`visitRecordKeys`），串行路径与 worker 都调它。写成两份副本的话，
 * 往后给检索加一类键（同义词、新的分词规则）就会只改到一边，而两边产出的索引都"看起来对"。
 *
 * 并发上限的判据是**内存带宽**，不是核数：本机 8 核、最大单集合 277794 records / 51.3 MB 文本
 * 实测，算的那一段 4 路 18.38s、7 路 27.26s —— 开到接近核数反而更慢，因为每个 worker 都要
 * 在自己的堆里过一遍文本并长出一张几十万键的表，瓶颈落在内存与 GC 上。见 hardware.mjs 里
 * I/O 与 CPU 两类并发的区分，这一段属于第三种情形：核多也快不起来。
 */
import { parentPort, workerData } from "node:worker_threads";
import { tokensOf, identifierTerms } from "../../../src/shared/search/search-core.mjs";

// 以 1 为前导的 1 至 3 个 UTF-16 码元最多占 49 位。即使首字符为 NUL，
// 不同长度的窗口也不会冲突。只在输出唯一键时展开成索引约定的字符串。
const radix = 65536;
export function postingKey(key) {
  if (typeof key === "string") return key;
  if (key < radix ** 2) return "g:" + String.fromCharCode(key);
  if (key < radix ** 3) return "g:" + String.fromCharCode(key / radix, key);
  return "g:" + String.fromCharCode(key / radix ** 2, key / radix, key);
}

export function lookupPostingSlot(slotFor, key) {
  if (typeof key !== "string") return undefined;
  if (!key.startsWith("g:") || key.length < 3 || key.length > 5) return slotFor(key);
  let gram = 1;
  for (let i = 2; i < key.length; i++) gram = gram * radix + key.charCodeAt(i);
  return slotFor(gram);
}

function visitRecordKeys(text, add, vocabulary) {
  const lower = text.normalize("NFC").toLowerCase();
  for (let n = 1; n <= 3; n++) {
    for (let i = 0; i <= lower.length - n; i++) {
      let key = 1;
      for (let j = 0; j < n; j++) key = key * radix + lower.charCodeAt(i + j);
      add(key);
    }
  }
  for (const token of lower.match(/[a-z_][a-z0-9_]*/gu) ?? []) add("w:" + token);
  for (const token of identifierTerms(text)) add("w:" + token);
  for (const token of tokensOf(text)) {
    if (/^[a-z][a-z0-9]*$/iu.test(token)) add("w:" + token.toLowerCase());
    if (/^[a-z]{4,32}$/iu.test(token)) vocabulary.add(token.toLowerCase());
  }
}

export function recordKeys(text, keys, vocabulary) {
  if (text.length > 4096) {
    // 长代码块常包含大量重复窗口，先按数字去重再还原字符串。
    const unique = new Set();
    visitRecordKeys(text, (key) => unique.add(key), vocabulary);
    for (const key of unique) keys.add(postingKey(key));
  } else visitRecordKeys(text, (key) => keys.add(postingKey(key)), vocabulary);
  return keys;
}

// 词键数量少，沿用 Map。每个文档可能有几十万个不同字符窗口，
// 直接在连续数组中查找，避免为每次命中访问装箱的数字和独立的 id 数组。
export function createPostingSlots() {
  const words = new Map();
  let count = 0;
  let grams = new Float64Array(2048),
    slots = new Uint32Array(grams.length);
  function locate(key) {
    // 开放寻址。散列只选择起点，比较时保留全部 49 位。前导 1 保证 0 是空槽。
    const h = Math.imul(key, 0x9e3779b1) ^ Math.imul(key / radix ** 2, 0x85ebca6b);
    const mask = grams.length - 1;
    let at = (h ^ (h >>> 16)) & mask;
    while (grams[at] && grams[at] !== key) at = (at + 1) & mask;
    return at;
  }
  function grow() {
    const prior = grams,
      oldSlots = slots;
    grams = new Float64Array(prior.length * 2);
    slots = new Uint32Array(grams.length);
    for (let i = 0; i < prior.length; i++) {
      if (!prior[i]) continue;
      const at = locate(prior[i]);
      grams[at] = prior[i];
      slots[at] = oldSlots[i];
    }
  }
  return (key, nextSlot) => {
    if (typeof key === "string") {
      const slot = words.get(key);
      if (slot !== undefined || nextSlot === undefined) return slot;
      words.set(key, nextSlot);
      return nextSlot;
    }
    const at = locate(key);
    if (grams[at]) return slots[at];
    if (nextSlot === undefined) return undefined;
    grams[at] = key;
    slots[at] = nextSlot;
    if (++count * 3 > grams.length * 2) grow();
    return nextSlot;
  };
}

/**
 * 一段区间的偏倒排表，编码成可零拷贝回传的扁平结构。
 *
 * 不用 Map 直接回传：结构化克隆几十万个字符串键与几百万个小数组，光克隆就比省下的算力贵。
 * 键与正文都以 UTF-16LE 字节＋长度表传输。gram 按 JavaScript code unit 切片，
 * 即便原文是合法 emoji，gram 边界也会产生独立代理项；UTF-8 会把它们变成 U+FFFD。
 * NUL 同样是合法内容，不能充当分隔符。所有大 Buffer 均转移所有权，不复制。
 */
export function encodePartial(texts, firstId) {
  if (!Number.isSafeInteger(firstId) || firstId < 0 || firstId + texts.length - 1 > 0x7fffffff)
    throw Error("posting record range exceeds signed 32-bit transport");
  const slotFor = createPostingSlots();
  const keys = [];
  const vocabulary = new Set();
  // 按首次命中给键编号。每个键只需两个整数，分别记录最后一条记录和累计次数。
  // 编号流按输入顺序分块，负数 ~id 标出一条记录的开头。
  let state = new Uint32Array(2048);
  const chunks = [];
  let chunk = new Int32Array(16384),
    used = 0,
    total = 0;
  const append = (value) => {
    if (used === chunk.length) {
      chunks.push(chunk);
      chunk = new Int32Array(65536);
      used = 0;
    }
    chunk[used++] = value;
  };
  let id = firstId;
  const add = (key) => {
    const nextSlot = keys.length * 2;
    const slot = slotFor(key, nextSlot);
    if (slot === nextSlot) {
      keys.push(postingKey(key));
      if (slot === state.length) {
        const next = new Uint32Array(state.length * 2);
        next.set(state);
        state = next;
      }
    } else if (state[slot] === id) return;
    state[slot] = id;
    state[slot + 1]++;
    append(slot);
    total++;
  };
  for (const text of texts) {
    append(~id);
    visitRecordKeys(text, add, vocabulary);
    id++;
  }
  chunks.push(chunk.subarray(0, used));

  // 已知每行长度后用最后一条记录的槽位存写入游标，直接填入最终传输数组。
  const counts = new Int32Array(keys.length);
  const ids = new Int32Array(total);
  for (let k = 0, at = 0; k < counts.length; k++) {
    state[k * 2] = at;
    counts[k] = state[k * 2 + 1];
    at += counts[k];
  }
  for (const values of chunks) {
    for (let i = 0; i < values.length; i++) {
      const slot = values[i];
      if (slot < 0) id = ~slot;
      else ids[state[slot]++] = id;
    }
  }
  const encoded = encodeTexts(keys);
  return {
    keyBlob: encoded.blob,
    keyLengths: encoded.lengths,
    keyEncoding: encoded.encoding,
    counts,
    ids,
    vocabulary: [...vocabulary],
  };
}

/** 把 texts 拼成一条 Buffer + 长度表，供跨线程零拷贝传输。 */
export function encodeTexts(texts) {
  const lengths = new Uint32Array(texts.length);
  let total = 0;
  for (let i = 0; i < texts.length; i += 1) {
    if (typeof texts[i] !== "string") throw Error("posting transport requires strings");
    lengths[i] = texts[i].length;
    total += texts[i].length * 2;
  }
  // An unpooled, exact buffer can be transferred even for tiny test shards;
  // pooled Buffer backing stores are not safe transfer-list ownership units.
  const blob = Buffer.allocUnsafeSlow(total);
  let at = 0;
  for (const text of texts) {
    const written = blob.write(text, at, text.length * 2, "utf16le");
    if (written !== text.length * 2) throw Error("incomplete posting text encoding");
    at += written;
  }
  return { blob, lengths, encoding: "utf16le-lengths-v1" };
}

export function encodedTextBuffer(blob, lengths, encoding) {
  if (encoding !== "utf16le-lengths-v1" || !(lengths instanceof Uint32Array) || !ArrayBuffer.isView(blob))
    throw Error("incompatible posting text transport");
  const buffer = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (buffer.length % 2) throw Error("invalid UTF-16 posting byte length");
  return buffer;
}

export function decodeTexts(blob, lengths, encoding) {
  const buffer = encodedTextBuffer(blob, lengths, encoding);
  const texts = [];
  let at = 0;
  for (const length of lengths) {
    const end = at + length * 2;
    if (end > buffer.length) throw Error("truncated posting text transport");
    texts.push(buffer.toString("utf16le", at, end));
    at = end;
  }
  if (at !== buffer.length) throw Error("trailing posting text bytes");
  return texts;
}

/* 判据是「我拿到了倒排分片的活」，不是「我是某个 worker」：便携 CLI 把整个仓打成一个
   bundle，别的 worker 池也会 import 到本文件的顶层。绑住自己的 workerData 约定。
   （同 build-search-worker.mjs 里那条注释记下的教训。） */
if (parentPort && workerData?.postingsShard) {
  const { blob, lengths, encoding, firstId } = workerData.postingsShard;
  const partial = encodePartial(decodeTexts(blob, lengths, encoding), firstId);
  parentPort.postMessage(partial, [
    partial.keyBlob.buffer,
    partial.keyLengths.buffer,
    partial.counts.buffer,
    partial.ids.buffer,
  ]);
}
