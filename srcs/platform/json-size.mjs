/** Estimate JSON size until it exceeds a shard budget. Large strings and
 * branches stop early so choosing a shard never serializes an entire proof. */
export function boundedJsonSize(value, budget) {
  if (value === undefined) return 0;
  if (typeof value === "string" && value.length > budget) return budget + 1;
  if (value === null || typeof value !== "object") return Buffer.byteLength(JSON.stringify(value));
  let bytes = 2;
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    bytes += Array.isArray(value) ? 1 : Buffer.byteLength(JSON.stringify(key)) + 2;
    bytes += boundedJsonSize(child, budget - bytes);
    if (bytes > budget) return bytes;
  }
  return bytes;
}
