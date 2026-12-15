import { navigationRef } from "../../shared/navigation/navigation-identity.mjs";
import { navigationRecordLocation } from "../../shared/navigation/navigation-record-codec.mjs";

const CALLBACK = Symbol.for("airi.symbol-resources.callback");
let localSequence = 0;
const identity = (ref) => JSON.stringify([ref.hash, ref.data, ref.bytes]);
const mirrorURL = (url) => {
  const mirror = new URL(url);
  if (!mirror.pathname.endsWith(".json")) throw Error("Invalid symbol registry URL");
  mirror.pathname = mirror.pathname.slice(0, -5) + ".js";
  return mirror;
};
const decodeRegistry = (text) => {
  const value = text.trim(),
    prefix = "airiSymbolResources(",
    suffix = ");";
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) throw Error("Invalid symbol registry wrapper");
  return JSON.parse(value.slice(prefix.length, -suffix.length));
};
function installSink() {
  globalThis.airiSymbolResources = (value) => document.currentScript?.[CALLBACK]?.(value);
}
function localRegistry(url, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    installSink();
    const script = document.createElement("script");
    let done = false;
    const finish = (value, error) => {
      if (done) return;
      done = true;
      delete script[CALLBACK];
      signal.removeEventListener("abort", abort);
      script.onload = script.onerror = null;
      script.remove();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(undefined, signal.reason);
    script[CALLBACK] = (value) => finish(value);
    script.onload = () => finish(undefined, Error("Symbol registry did not return data"));
    script.onerror = () => finish(undefined, Error("Symbol registry could not be loaded"));
    signal.addEventListener("abort", abort, { once: true });
    const request = new URL(url);
    // file:// has no fetch cache policy. This is a mutable current control,
    // so repeated source interactions must bypass the script memory cache.
    request.searchParams.set("airi-current", `${Date.now()}-${++localSequence}`);
    script.src = request.href;
    try {
      document.head.append(script);
    } catch (error) {
      finish(undefined, error);
    }
  });
}

/** This is a mutable collection control, not an addressed resource. Only the
 * selected table and all subsequent source bytes carry immutable identities. */
export function createSymbolCommentOverlay({ url, signal, timeoutMs = 10000 }) {
  let pending;
  const current = () => {
    if (!url) return Promise.resolve(undefined);
    if (!pending) {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const mirror = mirrorURL(url);
      pending = (
        mirror.protocol === "file:"
          ? localRegistry(mirror, requestSignal)
          : fetch(mirror.href, { cache: "no-store", signal: requestSignal }).then(async (response) => {
              if (!response.ok) throw Error("Symbol registry could not be loaded");
              // HTTP reads the same small mutable mirror as file transport, but
              // parses its fixed JSON envelope without executing JavaScript.
              return decodeRegistry(await response.text());
            })
      ).then((value) => {
        if (value?.version !== 1 || value.kind !== "symbol-resources" || !Array.isArray(value.comments))
          return undefined; // Historical/self-contained pages retain their native layer.
        return value.comments;
      });
      const clear = () => {
        pending = undefined;
      };
      void pending.then(clear, clear);
    }
    return pending;
  };
  return async (index) => {
    navigationRef(index);
    signal.throwIfAborted();
    try {
      const rows = await current();
      if (!rows) return undefined;
      const key = identity(index);
      let selected;
      for (const row of rows) {
        if (identity(navigationRef(row.index)) !== key) continue;
        const ref = row.comments === null ? null : navigationRef(row.comments);
        const comments = ref
          ? {
              hash: ref.hash,
              data: ref.data,
              bytes: ref.bytes,
              ...(row.location ? { __airiNavigationRecord: navigationRecordLocation(row.location) } : {}),
            }
          : null;
        const generation = comments ? identity(comments) : "empty";
        if (selected && selected.generation !== generation) throw Error("Conflicting symbol comment binding");
        selected = { comments, generation };
      }
      return selected;
    } catch {
      signal.throwIfAborted();
      // A missing current control must not disable immutable historical source.
      // No failed lookup or absence is retained across user interactions.
      return undefined;
    }
  };
}
