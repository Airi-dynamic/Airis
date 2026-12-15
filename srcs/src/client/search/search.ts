/** Stable reader entry points; implementation lives in independently testable modules. */
export { initSearch } from "./request/page";
export { initGlobalSearch } from "./request/global";
export {
  normalizeSearchQuery,
  findSearchRanges,
  normalizeSearchChunks,
} from "../../shared/search/search-core.mjs";
export {
  buildGlobalResultUrl,
  buildLocalDirectoryIndexUrl,
  findLocalDirectoryIndexFile,
} from "./results/links";
