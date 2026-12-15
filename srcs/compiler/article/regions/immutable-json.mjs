/** The JSON parser owns this plain tree. Freeze its records before handing
 * them to consumers that share the decoded article or search data. */
export function parseImmutableJson(bytes) {
  const value = JSON.parse(bytes);
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    for (const child of Object.values(item)) {
      if (child && typeof child === "object") pending.push(child);
    }
    Object.freeze(item);
  }
  return value;
}
