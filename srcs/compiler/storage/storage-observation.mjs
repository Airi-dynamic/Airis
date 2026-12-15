/** The host supplies write admission and retention observation for an operation.
 * Storage never imports the policies that implement those capabilities. */
import { AsyncLocalStorage } from "node:async_hooks";
const operations = new AsyncLocalStorage();
export const withStorageObservation = (observer, operation) => operations.run(observer, operation);
export const recordSemanticObject = (root, hash, write = false) =>
  operations.getStore()?.object(root, hash, write);
export const admitSemanticWrite = async (file, bytes) => operations.getStore()?.admit(file, bytes);
export const recordSemanticPublication = (file, bytes) => operations.getStore()?.publication(file, bytes);
