import { readerCompanionUrl } from "../resources/reader-companion";
import { inflateContentText } from "../resources/content-gzip";
import { resources } from "../resources/resource-provider";
import { wordInspectionInput } from "./word-classes";
import type { WordInspectionRequest, WordInspectionResult } from "./word-inspection.worker";

declare const __AIRI_WORD_INSPECTION_FILE__: string;
const workerFile =
  typeof __AIRI_WORD_INSPECTION_FILE__ === "undefined" ? null : __AIRI_WORD_INSPECTION_FILE__;
const workerUrl = readerCompanionUrl(workerFile);

export function createWordInspection() {
  type Analysis = WordInspectionResult["words"];
  const cache = new Map<string, NonNullable<Analysis>>();
  let lifetime = new AbortController();
  let preparation: Promise<Worker | null> | undefined;
  let worker: Worker | undefined;
  let sequence = 0;
  let pending: { id: number; finish: (words: Analysis) => void } | undefined;

  const disconnect = () => {
    worker?.terminate();
    worker = undefined;
    pending?.finish(null);
  };

  const prepare = async (signal: AbortSignal) => {
    if (!workerFile || typeof Worker !== "function") return null;
    const inline = workerUrl ? null : document.getElementById("reading-word-inspection")?.textContent;
    if (!workerUrl && !inline) return null;
    try {
      const bytes = await resources.read(
        {
          url: workerUrl ?? location.href + "#reading-word-inspection",
          digest: workerFile.slice(0, -3),
          encoding: "payload-script",
          cache: "parallel",
          ...(inline ? { source: new TextEncoder().encode(inline) } : {}),
        },
        signal,
      );
      const source = await inflateContentText(bytes, signal);
      signal.throwIfAborted();
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      let current: Worker;
      try {
        current = new Worker(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      current.onmessage = ({ data }: MessageEvent<WordInspectionResult>) => {
        if (current === worker && pending?.id === data.id) pending.finish(data.words);
      };
      current.onerror = current.onmessageerror = () => {
        if (current === worker) {
          disconnect();
          preparation = undefined;
        }
      };
      return (worker = current);
    } catch {
      return null;
    }
  };

  return {
    async analyze(passages: string[], signal: AbortSignal): Promise<Analysis> {
      if (signal.aborted || !passages.some((text) => wordInspectionInput.test(text))) return null;
      const key = JSON.stringify(passages);
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      const loading = (preparation ??= prepare(lifetime.signal));
      const current = await loading;
      if (!current && preparation === loading) preparation = undefined;
      if (!current || current !== worker || signal.aborted) return null;
      return new Promise((resolve) => {
        const id = ++sequence;
        const abort = () => finish(null);
        const finish = (words: Analysis) => {
          signal.removeEventListener("abort", abort);
          if (pending?.id === id) pending = undefined;
          if (words && key.length <= 4096) {
            cache.set(key, words);
            if (cache.size > 24) cache.delete(cache.keys().next().value!);
          }
          resolve(words);
        };
        pending?.finish(null);
        pending = { id, finish };
        signal.addEventListener("abort", abort, { once: true });
        try {
          current.postMessage({ id, passages } satisfies WordInspectionRequest);
        } catch {
          disconnect();
          preparation = undefined;
        }
      });
    },
    close() {
      lifetime.abort();
      disconnect();
      lifetime = new AbortController();
      preparation = undefined;
    },
  };
}
