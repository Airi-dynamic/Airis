/** Instance-owned context over one native async propagation domain. Each
 * private identity sees its nearest value even across another owner's run. */
import { AsyncLocalStorage } from "node:async_hooks";
const scope = new AsyncLocalStorage();

export function createOwnedAsyncContext() {
  const identity = {};
  const getStore = () => {
    for (let frame = scope.getStore(); frame; frame = frame.parent)
      if (frame.identity === identity) return frame.value;
  };
  return Object.freeze({
    getStore,
    run(value, operation, ...args) {
      if (Object.is(value, getStore())) return Reflect.apply(operation, null, args);
      return scope.run({ identity, value, parent: scope.getStore() }, operation, ...args);
    },
  });
}
