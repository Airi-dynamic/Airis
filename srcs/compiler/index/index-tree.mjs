import {
  IndexTree as SharedIndexTree,
  prepareIndexValue as prepare,
} from "../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "./index-codec.mjs";
export const prepareIndexValue = (value) => prepare(value, nativeIndexCodec);
export class IndexTree extends SharedIndexTree {
  constructor(store, limits, options) {
    super(store, limits, nativeIndexCodec, options);
  }
}
