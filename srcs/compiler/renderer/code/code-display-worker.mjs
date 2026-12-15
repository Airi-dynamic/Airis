/**
 * 一个 tokenization 工作线程：自己建一份运行时，按批收活、按批交活。
 *
 * 线程的意义在于绕开单线程：`codeToHast` 是同步的，主线程上无论开几个运行时都只能
 * 一个一个跑（实测 16 个运行时并发比串行慢 4 倍）。把整段计算搬进独立的线程，才算真的
 * 并起来 —— 实测两万件混合样本在 32 路下的墙钟是串行的 1/14.7（曲线见 code-display-pool.mjs）。
 *
 * 按批而不是逐个收发，是为了让消息开销摊薄：小片段本身只要 1ms 上下，一条消息的
 * 序列化加往返在同一个量级上，逐个发会把收益吃掉一块。实测（4000 件三行片段、16 路）
 * 把整份产物换成只回一个摘要，加速比只从 3.30× 变成 3.40× —— 回执的体积不是瓶颈，
 * 所以按批是为了摊薄**消息条数**，不是为了省字节。
 *
 * 线程内串行执行：一次只处理一条消息里的一个批次，所以这里的单运行时不会被并发使用，
 * 「谁调用谁独占」的契约天然成立。
 */
import { parentPort } from "node:worker_threads";
import { createReaderCodeRuntime } from "../../../render/code/rehype-reader-code.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { tokenizeText } from "./code-display-tokenize.mjs";

let runtime = null;

parentPort.on("message", async ({ id, items }) => {
  try {
    // 惰性建运行时：线程起来了但没活干的构建（缓存全命中）不该为它付 WASM 的初始化。
    runtime ??= await createReaderCodeRuntime();
    const artifacts = [];
    for (const { language, text } of items) artifacts.push(await tokenizeText(runtime, language, text));
    parentPort.postMessage({ id, artifacts });
  } catch (error) {
    // Error 实例过不了结构化克隆，堆栈与 cause 要按诊断模块的口径显式带上。
    parentPort.postMessage({ id, error: serializeError(error) });
  }
});
