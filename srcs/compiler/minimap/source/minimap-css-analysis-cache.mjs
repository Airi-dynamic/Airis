/** Exact stylesheet bytes own these small, immutable analysis results. Share
 * the command-wide budget across consumers; retain neither parser ASTs nor
 * profile/environment objects. Strings are charged at their UTF-16 size. */
const maximumBytes = 32 * 1024 ** 2,
  entries = new Map();
let retainedBytes = 0;
export function createMinimapCssAnalysisCache() {
  const scope = {};
  return (css, compute) => {
    let entry = entries.get(css);
    if (entry?.values.has(scope)) {
      entries.delete(css);
      entries.set(css, entry);
      return entry.values.get(scope);
    }
    const value = compute(),
      valueBytes = 2 * (JSON.stringify(value)?.length ?? 0) + 64;
    if (2 * css.length + valueBytes > maximumBytes) return value;
    if (!entry) {
      entry = { values: new Map(), bytes: 2 * css.length + 64 };
      entries.set(css, entry);
      retainedBytes += entry.bytes;
    } else {
      entries.delete(css);
      entries.set(css, entry);
    }
    entry.values.set(scope, value);
    entry.bytes += valueBytes;
    retainedBytes += valueBytes;
    while (retainedBytes > maximumBytes) {
      const oldest = entries.keys().next().value,
        removed = entries.get(oldest);
      entries.delete(oldest);
      retainedBytes -= removed.bytes;
    }
    return value;
  };
}
