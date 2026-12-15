/** Build-time values used by the browser-only bundle. */
declare const __AIRI_DOC_INDEX_FILE__: string;
declare const __AIRI_DOC_THEME_STORAGE_KEY__: string;

export const CLIENT_RUNTIME_CONFIG = {
  indexFile: __AIRI_DOC_INDEX_FILE__,
  themeStorageKey: __AIRI_DOC_THEME_STORAGE_KEY__,
} as const;
