/** Compatibility exports; each tree dialect owns its lowering and dependencies. */
export { renderCallchain, renderCallchainModel, lowerCallchainWeb } from "../relations/callchain-render.mjs";
export { renderFiletree, renderFiletreeModel, lowerFiletreeWeb } from "./filetree-render.mjs";
