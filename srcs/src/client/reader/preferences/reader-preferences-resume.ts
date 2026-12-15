/** BFCache keeps the old controllers alive while other pages can update their
 * shared preferences. Read a complete owner snapshot before changing its state;
 * unavailable storage must preserve the reader's session-only preferences. */
export function onReaderPreferencesResume(
  keys: readonly string[],
  apply: (saved: ReadonlyMap<string, string | null>) => void,
): void {
  addEventListener("airi:reader-resume", () => {
    let saved: Map<string, string | null>;
    try {
      saved = new Map(keys.map((key) => [key, localStorage.getItem(key)]));
    } catch {
      return;
    }
    apply(saved);
  });
}
