import { decodeInlinePayload, decodeInlinePayloadAsync } from "../../../shared/wire/inline-payload.mjs";
import { SharedReads } from "../../resources/shared-read";
/** Portable shards are inert compressed data. The reader and mirror share
 * decoded text, but neither acquires the other's DOM or materialization lease. */
const values = new Map<Element, string>(),
  pending = new WeakMap<Element, SharedReads<string>>();
let retained = 0;
function remember(script: Element, text: string) {
  const old = values.get(script);
  if (old !== undefined) retained -= old.length * 2;
  values.delete(script);
  values.set(script, text);
  retained += text.length * 2;
  while (retained > 32 * 1024 ** 2 && values.size > 1) {
    const first = values.keys().next().value!;
    retained -= values.get(first)!.length * 2;
    values.delete(first);
  }
  return text;
}
export function peekInlineContent(script: Element): string | null {
  const known = values.get(script);
  if (known !== undefined) return known;
  const raw = script.textContent ?? '""';
  if (raw.startsWith("{")) return null;
  const text = JSON.parse(raw);
  if (typeof text !== "string") throw Error("Invalid inline content");
  return remember(script, text);
}
export async function readInlineContent(script: Element, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const known = peekInlineContent(script);
  if (known !== null) return known;
  let reads = pending.get(script);
  if (!reads) {
    reads = new SharedReads<string>();
    pending.set(script, reads);
  }
  return reads.read("content", signal, async (shared) => {
    const value = JSON.parse(script.textContent ?? "{}");
    const small =
      value.bytes !== undefined &&
      value.bytes <= 65536 &&
      typeof value.data === "string" &&
      value.data.length <= 11000;
    const text = small ? decodeInlinePayload(value) : await decodeInlinePayloadAsync(value, shared);
    shared.throwIfAborted();
    return remember(script, text);
  });
}
