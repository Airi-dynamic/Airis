import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

/** Optional delivery conditions for real compiled pages. One server shares
 * its response slots and body bandwidth; compiler/HMR traffic stays outside. */
export async function loadNetworkProfile(file = process.env.NETWORK_PROFILE) {
  if (!file) return null;
  const filename = path.resolve(file),
    input = JSON.parse(await readFile(filename, "utf8")),
    config = {};
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error(`NETWORK_PROFILE 需要 JSON 对象：${filename}`);
  if (input.protocol !== undefined) {
    if (!["http1", "h2"].includes(input.protocol))
      throw Error(`NETWORK_PROFILE protocol 需要 http1 或 h2：${filename}`);
    config.protocol = input.protocol;
  }
  for (const name of ["latencyMs", "bytesPerSecond", "maxConcurrentResponses"]) {
    const value = input?.[name] ?? 0;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      (name === "maxConcurrentResponses" && !Number.isSafeInteger(value))
    )
      throw Error(
        `NETWORK_PROFILE ${name} 需要非负${name === "maxConcurrentResponses" ? "整数" : "数值"}：${filename}`,
      );
    config[name] = value;
  }
  const responses = [],
    transfers = [];
  let active = 0,
    transferring = false;

  const enter = (signal) => {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", cancel);
        active++;
        resolve(() => {
          active--;
          responses.shift()?.();
        });
      };
      const cancel = () => {
        const at = responses.indexOf(start);
        if (at >= 0) responses.splice(at, 1);
        reject(signal.reason);
      };
      if (!config.maxConcurrentResponses || active < config.maxConcurrentResponses) start();
      else {
        responses.push(start);
        signal.addEventListener("abort", cancel, { once: true });
      }
    });
  };
  const drain = async () => {
    if (transferring) return;
    transferring = true;
    try {
      while (transfers.length) {
        const item = transfers.shift();
        item.signal.removeEventListener("abort", item.cancel);
        try {
          await delay((item.bytes * 1000) / config.bytesPerSecond, undefined, { signal: item.signal });
          item.resolve();
        } catch (error) {
          item.reject(error);
        }
      }
    } finally {
      transferring = false;
    }
  };
  const transfer = (bytes, signal) => {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const item = { bytes, signal, resolve, reject };
      item.cancel = () => {
        const at = transfers.indexOf(item);
        if (at >= 0) transfers.splice(at, 1);
        reject(signal.reason);
      };
      transfers.push(item);
      signal.addEventListener("abort", item.cancel, { once: true });
      void drain();
    });
  };
  const paced = async function* (source, { signal }) {
    // A short body interval keeps cancellation and neighbouring requests
    // responsive without buffering a whole response before its artificial wait.
    const size = Math.max(1, Math.min(65536, Math.floor(config.bytesPerSecond / 25)));
    for await (const bytes of source) {
      for (let at = 0; at < bytes.length; at += size) {
        const chunk = bytes.subarray(at, at + size);
        await transfer(chunk.length, signal);
        yield chunk;
      }
    }
  };
  return {
    config,
    filename,
    async send(response, body, { status = 200, signal }) {
      const leave = await enter(signal);
      try {
        if (config.latencyMs) await delay(config.latencyMs, undefined, { signal });
        signal.throwIfAborted();
        response.writeHead(status);
        if (body === undefined) {
          response.end();
          await finished(response, { signal, cleanup: true });
          return;
        }
        response.flushHeaders();
        const source =
          typeof body === "string" || ArrayBuffer.isView(body)
            ? Readable.from([typeof body === "string" ? Buffer.from(body) : body])
            : body;
        if (config.bytesPerSecond) await pipeline(source, paced, response, { signal });
        else await pipeline(source, response, { signal });
      } finally {
        leave();
      }
    },
  };
}
