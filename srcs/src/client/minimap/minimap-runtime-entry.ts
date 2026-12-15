import { initLiveMinimap } from "./minimap-runtime";

// One classic export; the loader takes it into its own lifetime after execution.
window.__airiMinimapRuntime = initLiveMinimap;
