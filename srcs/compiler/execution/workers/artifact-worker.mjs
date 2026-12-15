import { deserializeError } from "../diagnostics.mjs";

import { keyOf } from "../../storage/content-identity.mjs";

/** One listener per task port multiplexes independent artifact leases. A
 * duplicate key in the same worker shares its in-flight computation rather
 * than appearing as a recursive dependency to the generation coordinator. */
const taskPorts = new WeakMap();
function taskPort(port) {
  let state = taskPorts.get(port);
  if (state) return state;
  state = { pending: new Map(), inFlight: new Map(), listening: false };
  const fail = (error) => {
    for (const request of state.pending.values()) request.reject(error);
    state.pending.clear();
    detach();
  };
  const detach = () => {
    if (!state.listening) return;
    state.listening = false;
    port.off("message", receive);
    port.off("messageerror", fail);
    port.off("close", closed);
  };
  const closed = () => fail(Error("artifact task port closed before its reply"));
  const receive = (response) => {
    const request = state.pending.get(response.id);
    if (!request) {
      fail(Error("unexpected artifact reply"));
      return;
    }
    state.pending.delete(response.id);
    if (!state.pending.size) detach();
    if (response.error) request.reject(deserializeError(response.error));
    else request.resolve(response);
  };
  state.listen = () => {
    if (state.listening) return;
    state.listening = true;
    port.on("message", receive);
    port.on("messageerror", fail);
    port.on("close", closed);
  };
  state.detach = detach;
  taskPorts.set(port, state);
  return state;
}

export function coordinatedNode(port, session, type, version, parameters, dependencies, compute) {
  const key = keyOf("compiler-node/v1", type, version, parameters, dependencies);
  const state = taskPort(port);
  if (state.inFlight.has(key)) return state.inFlight.get(key);
  const job = (async () => {
    const lease = await new Promise((resolve, reject) => {
      state.pending.set(key, { resolve, reject });
      state.listen();
      try {
        port.postMessage({ type: "artifact-acquire", id: key, key });
      } catch (error) {
        state.pending.delete(key);
        if (!state.pending.size) state.detach();
        reject(error);
      }
    });
    if (!lease.compute) {
      const bytes = await session.store.get(lease.digest);
      if (!bytes) throw Error(`shared artifact missing or corrupt: ${lease.digest}`);
      session.counters.shared++;
      return { key, digest: lease.digest, value: JSON.parse(bytes) };
    }
    const result = await session.node(type, version, parameters, dependencies, compute);
    port.postMessage({ type: "artifact-complete", key, digest: result.digest });
    return result;
  })();
  state.inFlight.set(key, job);
  void job.then(
    () => state.inFlight.delete(key),
    () => state.inFlight.delete(key),
  );
  return job;
}
