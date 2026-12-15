import { AsyncLocalStorage } from "node:async_hooks";
import { deserializeError } from "../diagnostics.mjs";
const scope = new AsyncLocalStorage();
export const currentTaskResources = () => scope.getStore();
export async function withTaskResources(port, run) {
  if (!port) return run();
  let next = 0;
  const pending = new Map();
  const request = (message) => {
    const id = next++;
    const result = Promise.withResolvers();
    pending.set(id, result);
    port.postMessage({ ...message, id });
    return result.promise;
  };
  const fail = (error) => {
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  port.on("message", (message) => {
    const p = pending.get(message.id);
    if (!p) return fail(Error("unknown resource reply"));
    pending.delete(message.id);
    if (message.error) p.reject(deserializeError(message.error));
    else p.resolve(message.value);
  });
  port.on("messageerror", fail);
  port.on("close", () => fail(Error("resource port closed")));
  const client = {
    frontierReady: () => port.postMessage({ type: "frontier-ready" }),
    nextBlock: () => request({ type: "next-block" }),
    searchProjectionReady: (reference) => request({ type: "search-projection-ready", reference }),
    nativePageReady: async () => {
      const result = await request({ type: "native-page-ready" });
      // The coordinator has retired the frontend and returned its excess
      // lease. Subsequent page caches derive from the surviving grant too.
      if (process.env.AIRI_COMPILER_RESOURCES)
        process.env.AIRI_COMPILER_RESOURCES = JSON.stringify({
          ...JSON.parse(process.env.AIRI_COMPILER_RESOURCES),
          memoryBytes: result.retainedBytes,
        });
      return result;
    },
    batch: (tasks, shared) => request({ type: "batch", tasks, shared }),
    spawn(task) {
      const ticket = next++;
      port.postMessage({ type: "spawn", ticket, task });
      let joined;
      const result = {
        then(resolve, reject) {
          joined ??= request({ type: "join", ticket });
          return joined.then(resolve, reject);
        },
      };
      return { result, close: () => Promise.resolve(result).catch(() => {}) };
    },
  };
  try {
    return await scope.run(client, run);
  } finally {
    fail(Error("resource task finished"));
    port.close();
  }
}
