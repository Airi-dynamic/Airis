/** Capture the classic entry while it runs. Packed entries inherit the URL
 * of their external script. Single-file readers have only embedded payloads. */
const entry = typeof document !== "undefined" ? (document.currentScript as HTMLScriptElement | null) : null;
const base = entry?.dataset.readerEntryBase || entry?.src;

export function readerCompanionUrl(file: string | null): string | null {
  return file && base ? new URL(file, base).href : null;
}
