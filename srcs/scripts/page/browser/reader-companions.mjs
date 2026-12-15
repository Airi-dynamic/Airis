// The app digest binds these lazy resources to the reader that can use them.
// The HTML references also make them part of recovery and offline delivery.
export const readerCompanions = {
  searchWorkerJS: { define: "__AIRI_SEARCH_WORKER_FILE__", attribute: "data-search-worker-src" },
  mapRuntimeJS: { define: "__AIRI_MINIMAP_RUNTIME_FILE__", attribute: "data-map-runtime-src" },
  wordInspectionJS: { define: "__AIRI_WORD_INSPECTION_FILE__", attribute: "data-word-inspection-src" },
};
