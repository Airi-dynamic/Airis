import { AsyncLocalStorage } from "node:async_hooks";

const capture = new AsyncLocalStorage();

// Keep host scheduling policy out of the semantic conversion dependency graph.
export const runCapture = (scope, compute) => capture.run(scope, compute);

export function captureSourceTask(bytes, compute, fallback, options) {
  const scope = capture.getStore();
  return scope && !scope.exclusive ? scope.source(bytes, compute, options) : fallback();
}

export function captureTokenizeTask(compute) {
  const scope = capture.getStore();
  return scope && !scope.exclusive ? scope.tokenize(compute) : compute();
}

export function captureNativeCollection(compute) {
  const scope = capture.getStore();
  return scope && !scope.exclusive ? scope.collect(compute) : compute();
}

/** Only the actual native collect owner overrides ambient execution resources. */
export const captureExecutionResources = () => capture.getStore()?.resources;
export const captureDisplayLanes = () => capture.getStore()?.tokenizeLanes;
